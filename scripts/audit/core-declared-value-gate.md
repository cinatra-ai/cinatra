# Extension model ids, skill names, tool prefixes, personas and family words in core

Core must not repeat an extension model id, skill name or persona line. It must not
register a tool whose name starts with an extension's prefix. A text on a core screen
must not name the things of one extension family (cinatra#8997).
The root test suite runs this check (cinatra#7327).

```sh
node scripts/audit/core-declared-value-gate.mjs
node scripts/audit/core-declared-value-gate.mjs --census
```

The first command checks the recorded list. The second prints what the
current declarations match. Use `--root <dir>` to read another checkout.

## Scope

The check reads packs at the commits in both locks. A missing required pack
fails. The check names and skips absent development-only packs. A missing or
invalid lock or manifest fails. Each pack that is present must be a git
checkout of its own that holds the pinned commit.

The check presumes a checkout whose files and folders can be read.

A pack can declare any combination of model ids, skill names, tool
prefixes and personas. The check passes even when no pack declares any. It rejects a
pack that breaks these rules.

- Every pack must have a `cinatra` object. If present, `cinatra.llmProvider`
  and its `models` field must also be objects.
- In `models`, `default` must be a nonempty string if present.
  `allowed` must be a list of nonempty strings if present.

The shared prefix reader checks these fields in `cinatra` when present.

- `mcpPrimitivePrefixes` and `connectionKeys` must be lists of nonempty
  strings. Each connection key must be unique.
- `consumesConnectionFrom` must be a scoped package name other than the
  pack's own name.
- `connectionConfigurationOnly` must be a boolean.

The product's own checks cover other rules, such as a missing `default`,
an empty `allowed` or a `default` outside `allowed`.

Only packs with a truthy `cinatra.kind` supply skill names.
The check reads `cinatra.capabilities` only if it is an object.
It skips arrays. Only nonempty string values count.
Each `skills/<name>/SKILL.md` also supplies the folder name.
A linked `SKILL.md` counts when its target exists in the pinned commit.
A link with a missing target does not count.

The check reads regular files under `src/` and `packages/`. It reads source
files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`) and
every `.json` file. Both scans skip these folders and trees.

- At any depth, folders named `node_modules`, `.git`, `.next`, `.turbo`,
  `dist`, `build`, `coverage`, `__tests__`, `tests`, `__stubs__`, `__mocks__`,
  `__fixtures__`, `__snapshots__`, `fixtures`, `test-support`, `mocks` or `e2e`.
  A folder named `test` stays in scope.
- The exact trees `src/lib/generated/`, `src/lib/authz/__generated__/`,
  `src/lib/object-history/__generated__/` and `src/app/design-fixtures/`.

Only the source scan skips these files.

- File names containing `.test.`, `.spec.`, `.fixture.` or `.stories.`,
  or starting with `vitest.` or `vite.config.`.
- Files ending in `.d.ts`, `.d.mts` or `.d.cts`. The helper modules
  `fixtures`, `conformance-fixtures` and `testing` are also excluded with
  any of the listed source extensions.

A file that fails to parse fails the check by name. The TypeScript parser
reads JSON with comments, including `tsconfig.json`.

## What counts

The check looks for model ids as whole words in these texts. A tagged template
whose written text differs from its cooked text counts only as a whole text.
CRLF line ends are read as LF.

- String literals, including sentences, SQL, quoted keys and JSX attributes.
- Templates without substitutions.
- The fixed parts of a template with substitutions, as the table below says.
- JSX text.
- JSON keys and string values. JSON supplies model matches only.

A letter, digit, underscore or hyphen on either side continues the word.
Letters and digits include Unicode. A point continues the word only if
the character beyond it is a letter or digit. So `example-5` counts in
`Use example-5.`, `'example-5'` and `org/example-5`, but not in
`example-5.5` or `example-5-mini`. A match that lies
completely inside a longer one does not count. Matches that only overlap both
count.

Two occurrences in one sentence count twice. The report gives
the line of each match, or the start of the piece if escapes change the text.
The base and current files use the same rules.

The TypeScript parser gives the fixed parts of a template with substitutions:
the head, each middle and the tail. The check reads each part by itself, in an
expression, a tagged template and a template type. An id at an edge where a
substitution stands is no whole word, because the value can continue it. The
same holds when only a point stands between them.

| Text, with the declared id `example-5` | Outcome |
|---|---|
| Head: `` `Use example-5 or ${a}` `` | Reports the id. |
| Middle: `` `${a} example-5 ${b}` `` | Reports the id. |
| Tail: `` `${a}('example-5')` `` | Reports the id. |
| Tagged template written as read: `` tag`Use example-5 or ${a}` `` | Reports the id. |
| Template type: `` type X = `Use example-5 or ${string}` `` | Reports the id. |
| Template inside a substitution: `` `${`Use example-5 or ${a}`}` `` | Reports the id. |
| The edge without a substitution: `` `example-5 ${a}` ``, `` `${a} example-5` `` | Reports the id. |
| The id in two parts of one template | Counts two, each with its line. |
| A substitution touches the id: `` `example-5${a}` ``, `` `${a}example-5` ``, `` `${a}example-5${b}` `` | Ignores it. |
| Only a point stands between them: `` `example-5.${a}` ``, `` `${a}.example-5` `` | Ignores it. |
| Tagged template part written another way than read | Ignores it. |
| An id of letters and digits alone in a part | Ignores it. |

A skill name counts in two places:

- as a whole string literal, a whole template without substitutions or a whole
  trimmed JSX text node. A quoted key counts.
- as a whole word in a fixed part of a template with substitutions
  (cinatra#8333). The rules for words, edges, lines and tagged templates are the
  same as for a model id in such a part.

| Text, with the declared skill `example-page-writing` | Outcome |
|---|---|
| `"example-page-writing"` | Reports the name. |
| `` `Use example-page-writing for ${a}` ``, `` `${a}:example-page-writing` ``, `` `skills/example-page-writing/${a}` `` | Reports the name. |
| `"Use example-page-writing."`, `` `Use example-page-writing.` `` | Ignores it. |
| `` `example-page-writing-extra ${a}` `` | Ignores it. |
| A substitution touches the name, or only a point stands between them: `` `example-page-writing${a}` ``, `` `${a}.example-page-writing` `` | Ignores it. |
| The name equals a background job of core | Ignores it. |

The job module is `src/lib/background-jobs-names.ts`. The check copies it
into an empty folder and loads it alone from that copy.
Only the values of `BACKGROUND_JOB_NAMES` count as jobs.

- The head's module is always read. A load error, a missing object or a
  value other than a string fails the check. Empty objects and blank
  strings are valid.
- The base's module is read only when the list has a new skill entry. The
  same faults then refuse the entry. Without such an entry the base's module
  decides nothing.

The check reads core tool registrations separately from
`src/lib/authz/__generated__/inventory.json`. It skips only rows marked `passthrough`.
Each row whose `primitiveName` starts with a declared prefix counts once.
The report gives the first matching literal's line or line 1.

## Assistant personas

The check reads `assistant.persona` from `cinatra/config.json` at each
package root. It splits the text at line breaks and trims each line.
It uses the same product files, exclusions and literal parser as the
model and skill scan. Each unlisted match fails the check.

| Behaviour | What the check reads | Outcome |
|---|---|---|
| Required lock | A required pack's persona, regardless of pack kind | Reports the file and package for each match. |
| Development lock | A checked-out development pack's persona | Reports the file and package for each match. |
| Pinned config | The config at the locked commit | Ignores working tree edits. |
| Whole line | A literal equal to a trimmed line | Reports the line. |
| Longer literal | A literal containing a complete line | Reports the matching line alone. |
| Multiline template | A template spanning several lines without substitutions | Reports each matching line. |
| JSX text | A trimmed JSX text node | Reports each matching line. |
| Joined array | Separate literals in an array passed to `.join()` | Reports complete lines in each literal. |
| Line length | Characters after trimming | Skips 39 or fewer and checks 40 or more. |
| Original text | A file with its own wording | Passes when no line matches. |
| Tests and fixtures | Excluded test and fixture files | Never opens them. |
| Comment | Quoted text in a comment | Ignores it. |
| Template with substitutions | A fixed part (head, middle or tail) containing a complete line, also directly beside a substitution (cinatra#8333) | Reports the line at its place. |
| Line cut by a substitution | A line that stands in two parts of a template, or in one part without its end | Ignores it. |
| Line assembled at runtime | Parts of a line in separate literals | Leaves the parts separate and reports no match. |
| Display name | `assistant.displayName` | Ignores it. |
| Missing config | No `cinatra/config.json` | Adds no lines. |
| Missing assistant | Config without `assistant` | Adds no lines. |
| Invalid JSON | Config that cannot be parsed as JSON | Fails the check. |
| Invalid assistant | A present `assistant` that is null, an array or a primitive | Fails the check. |
| Invalid persona | A missing, empty or non-string `assistant.persona` | Fails the check. |
| Recorded count | A `persona` entry whose value is the trimmed line | Counts each containing literal, or fixed part of a template, once per line. Only the exact count passes. |
| New entry | A persona entry absent from the base list | Fails even when the pin moved and core already held the line. |
| Dropped entry | The recorded file after the declaration disappears | Rejects removal while a literal still contains the line. |
| Missing development checkout | A development-only pack without a checkout | Names the pack and skips it. |

## Family words

A family word names a kind of record that an artifact extension brings, such as a
campaign. Core's screens speak about core's own things and leave these words to the
extensions.

### Where the words come from

The check reads the pinned `package.json` of each pack whose `cinatra.kind` is `artifact`
and that `cinatra-dev-extensions.lock.json` pins. A pack of the required lock gives no word:
those packs name kinds of content, such as an image or a PDF, that every installation has.

| Source | Example | Word |
|---|---|---|
| `cinatra.displayName` without a last "Artifact(s)" or "Record(s)" | `Blog Post` | blog post |
| The record name in `cinatra.artifact.objectTypes[].type` | `@vendor/pack:sent-email` | sent email |
| The noun of each `<noun>Id` property in the `schema` of such an entry, at any depth | `campaignId` | campaign |

A property name ends in `Id`, `_id` or `-id`, or in `ID` after a small letter or a digit. In
a name such as `CRMID` the noun has no clear end, and it gives no word. The record name and the
noun are split into words like this:

| Case | Example | Words |
|---|---|---|
| Camel and Pascal | `sentEmailId`, `SentEmailId` | sent email |
| An acronym first, in the middle, last | `CRMLeadId`, `newCRMLeadId`, `newCRMId` | crm lead, new crm lead, new crm |
| Digits | `web2LeadId` | web 2 lead |
| Snake and kebab | `sent_email_id`, `sent-email-id` | sent email |

One letter between two words is a word too: `draftXPostId` gives "draft x post". More than one
`_` or `-` reads like one. A word shorter than three letters is not taken.

A display name gives a word only when it holds nothing but letters, digits, spaces and hyphens.
A name with another sign, such as "A/B Test" or "Buyer's Guide", gives none; the record name
and the `<noun>Id` properties of that pack are still read.

In the schema the check enters only the keywords that hold schemas:

- each entry of `properties`, `patternProperties`, `$defs`, `definitions`, `dependentSchemas`
  and `dependencies`. The key there is a name, also when it is spelled like a keyword, such as
  `default`. Only the names in `properties` give words;
- the value, or each value of a list, of `items`, `prefixItems`, `additionalItems`,
  `unevaluatedItems`, `contains`, `additionalProperties`, `unevaluatedProperties`,
  `propertyNames`, `allOf`, `anyOf`, `oneOf`, `not`, `if`, `then`, `else` and `contentSchema`.

Every other keyword (`const`, `enum`, `default`, `examples`, `required` and unknown ones) holds
data and is not entered. A `$ref` is not followed; the definitions of the same schema are read.

A package name gives no word. An extension may have any name, so words from names cannot be
the border (cinatra#5060). A pack fails the check when its `displayName` is no string, its
`artifact` no object, its `objectTypes` no list or a `type` there not of this form.

### Which texts are read

Files ending in `.tsx`, from the same folders and with the same exclusions as the source scan.

- The text between JSX tags, and a string or template in braces there. Not in `<style>` and
  `<script>`.
- The value of a JSX attribute, or of a key in an object literal, with one of these names:
  `title`, `subtitle`, `heading`, `label`, `description`, `placeholder`, `hint`, `tooltip`,
  `caption`, `blurb`, `badge`, `message`, `text`, `body`, `error`, `alt`, `aria-label`,
  `aria-description`, `aria-roledescription`, `aria-placeholder`, `aria-valuetext`, or a name
  that ends in `Title`, `Label`, `Description`, `Placeholder`, `Message` or `Text`.

### How a text is put together

The check builds each text from its parts in their order and looks for the words in the whole
text. A part that can be one of several texts is read with each of them.

| Part | How it is read |
|---|---|
| Text between tags, a string, a template, `+` between strings | Joined to the text beside it. |
| A string in braces or in a template's `${}`, also in parentheses or with `as`, `satisfies` or `!` | Joined. |
| `null`, `undefined`, `true`, `false`, an empty string, a comment in braces | Gives nothing. The text on both sides is joined. |
| `a ? x : y` | Each branch joined. |
| `a && x` | Joined with `x`, and joined with nothing. |
| `a \|\| x`, `a ?? x` | Each side joined. |
| Any other value: a name, a number, a call, a list | Stands in the text as an unknown character. |
| An element, also `<b>` or `<br />` | Ends the text. Its own text is read by itself. |

No phrase reaches over a value or an element. A line break between a text and the next part
joins them without a space, as JSX does. A line break inside a text is a space, and so is
`&nbsp;`, also written `&#160;` or `&#xa0;`. Any other entity, such as `&ensp;` or `&#8209;`, stands as it is written, so no phrase
reaches over it.

Then addresses and handles are left out of the text that was put together. A run of characters
without a space that holds `://` or `@` is an address, an email address, a handle or a package
name, and no word is read in it. So `@{a ? "campaign" : "sales"}` and `@{scope}/campaign` pass,
and `@{scope} campaign` does not. An element ends such a run. A path without these signs, such as
`/campaign`, is text.

So `Shell {n === 1 ? "log" : "logs"}` holds "shell log", and
`{n} contact{n === 1 ? "" : "s"}` holds "contacts".

A word counts in any letter case and only as a whole word: a letter, a digit or an
underscore beside it continues it. The words of a phrase may stand apart by spaces, line
breaks or hyphens, or be written together ("LinkedIn"). A place is known by its first character in the source and counts once,
also when two choices give it. When two words cover one place, the longer counts. Each
condition is read as independent of the others. The report names the declared word.

### Singular and plural

A declared word is read in its singular and its plural. The last word of a phrase changes.
The first row that fits decides.

| Ending of the singular | Plural |
|---|---|
| a consonant and `y` (company) | `ies` |
| `sis`, `xis` (analysis, axis) | `ses`, `xes` |
| `iz` (quiz) | `izzes` |
| `s`, `x`, `z`, `ch`, `sh` (status, mailbox, branch) | and `es` |
| any other (campaign) | and `s` |

| Ending of the plural | Singular |
|---|---|
| `ss`, `us`, `is` (status) | none, the word is a singular |
| a consonant and `ies` (companies) | `y` |
| `izzes` (quizzes) | `iz` |
| `lyses`, `theses`, `crises`, `nopses`, `gnoses` (analyses) | `sis` |
| `es` after `ss`, `x`, `zz`, `sh`, `tch`, `nch`, `rch`, `ch` with two of the vowels a, e, o before it, or `us` with no a, e, o before it (mailboxes, branches, statuses) | without `es` |
| any other `s` (campaigns, databases) | without `s` |

"News", "series", "species", "goods" and "basics" have one form. "Alias", "atlas", "bias",
"canvas", "chaos", "gas" and "lens" are singulars, and so are "calorie", "cookie" and "movie";
their plurals give them back. A singular shorter than four letters is not made, because it is too
likely another word: "logs" does not give "log". A form that is a general word, also written together, is not read.
Irregular plurals, such as "people" and "heroes", are not made.

### General words

Some declared words are also words of core or of ordinary English. They pass, in the
singular and in the plural. The list stands with its reasons in
`scripts/audit/lib/family-words.mjs` (`GENERAL_WORDS`). It only permits words. A pack never
has to be added to it or to declare anything for it.

| Word | Reason |
|---|---|
| artifact | core keeps artifacts of every type and has a page for them |
| run | core runs agents and shows each run |
| connector | a kind of extension that core installs and lists |
| account | the account a person signs in with |
| thread | a conversation in core's chat |
| audit | core's own audit log |
| profile | the profile of a person or a vendor |
| destination | the destination class in core's review policy |
| recipient | who receives an invitation or an email that core sends |
| email | a person's address, and the email that core sends |
| created by run | core records which run made an item |
| latest representation revision | core's own record of the versions of an item |
| external | ordinary English |
| body | ordinary English for the main part of a text |
| contract | ordinary English for an agreed form between two programs |
| screenshot | ordinary English for a picture of a screen |
| guide | ordinary English for instructions |
| post (singular only) | also a verb and an HTTP method |
| contact (singular only) | also a verb, as in "Contact your administrator" |
| company (singular only) | ordinary English, as in "Company name" |

### Limits of this stage

Not read: texts in `.ts` files, tool descriptions and prompts, arguments of toast and error
calls, texts that reach the screen through a variable, a default value or a function call,
and strings in lists. A verb that looks like a plural, as in "Posts the result" or "Contacts
the server", is refused: write it another way. A bare word that only a package name carries, such as "blog",
"podcast", "marketing" or "WordPress", is not a family word, for the reason above.

## The recorded list

`core-declared-value-gate.recorded.json` records a count and an issue for
each kind, file and value. For a tool, the value is its full name.

The list must say `"stage": 5`. It may be empty. Stage 5 added the family words. The
reading of skill names and persona lines in templates with substitutions found no place on
main, so it came without a new stage.
Every match needs an entry with the exact count.
Lower the count as matches disappear. Remove an entry only when its last
match leaves the file. This holds even if the pack or declaration goes away.
Remove a skill entry when its name becomes a core job.
The check also looks for values dropped from the base list in current core.

## Base comparison

The check uses `CORE_DECLARED_VALUE_BASE` first. Next comes the merge
group's base commit from the event file. A merge group event without a
valid base commit fails at this step. Next comes `origin/<branch>` from
`GITHUB_BASE_REF`. Pull requests need a base. Other runs check the tree
alone if no base is set.

The check compares only lists of the same stage. A base list of an earlier
stage (or without one) was written under another reading of core, so its
entries are not compared. The change that raises the stage writes the list new,
and its review reads the entries it adds. A base list of a later stage fails.

Git must confirm that both the gate and list were absent at introduction.
If the list grew against the base, the base moved and the branch left the
list untouched, the check compares growth with the merge base. A merge
group run always compares with its own base commit.

Higher counts and new tool or persona entries fail. A new model, skill or family
word entry needs all of the following.

- The base file and both base locks must parse.
- The same file must hold at least the recorded number of matches at the
  base, read by the same rules.
- The check must read every pinned pack. It names unread packs.
- At least one pack must declare the value. Each declaring pack must be new
  to both locks or have a different `resolvedSha` from the base.
- For a skill, the base's job module must load alone and the name must be
  absent from its jobs.

The repository test checks which development packs are missing.
When `requiredOnlyTree()` marks a required-only run, the full tree handles
the base comparison.

## Stated limits

The check skips comments, regular expressions and unquoted property names.
It does not assemble ids at run time, as in `"example-" + n` or
`example-${n}`. In a template with substitutions it reads no id and no skill
name that touches a substitution. An id made of letters and digits alone
counts only as a whole text after trimming.
Inside longer text without a substitution a skill name does not count. In a
part of a template with a substitution it counts, also in a sentence.
JSON files are read for model ids only.

The tool check covers only inventory registrations. A place can also
appear in the border ledger.

The check does not follow a link in place of the whole `skills` folder.
A linked `SKILL.md` whose target lies outside the pack does not count.

The check skips skill names made of letters and digits alone because they
can be ordinary words. The job module can import only Node's own modules,
because it is loaded alone. Recurring schedule ids are not job names. A
skill name that matches a whole job name belongs to core.

The check knows no ids that packs do not declare, except for recorded
values in their recorded files.

The shared readers refuse locks that pin no pack at all, an inventory
without any core tool and a root `package.json` whose
`cinatra.devExtensions` is missing or names a pack without a pin.
An inventory row of core without a `primitiveName` fails unless it is
marked `passthrough`.

A checkout holds only the pinned commit of a pack. For a moved pin the
check therefore compares the two pins, not the two manifests.
