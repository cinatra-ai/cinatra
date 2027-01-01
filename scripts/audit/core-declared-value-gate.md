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
extensions. This stage reads few forms, and those exactly.

### Where the words come from

The check reads the pinned `package.json` of each pack whose `cinatra.kind` is `artifact`
and that `cinatra-dev-extensions.lock.json` pins. A pack of the required lock gives no word:
those packs name kinds of content, such as an image or a PDF, that every installation has.

| Source | Read when it is | Example | Word |
|---|---|---|---|
| `cinatra.displayName` | words of ASCII letters (`A`-`Z`, `a`-`z`) with one space between them | `Blog Post` | blog post |
| The record name in `cinatra.artifact.objectTypes[].type`, written `@vendor/pack:name` with a vendor and a pack of ASCII letters, digits, `_` and `-`, as the product requires | words of `a`-`z` with one hyphen between them | `@vendor/pack:sent-email` | sent email |
| A key of the top-level `properties` in the `schema` of such an entry | letters `a`-`z` and then `Id` | `campaignId` | campaign |

The whole name is the word. Nothing is added to it and nothing is taken from it: "Voyage Records"
gives "voyage records" and not "voyage". A name in any other form gives no word and does not fail
the check; "Next stage" names those forms. A name of one or two letters gives no word either.

A package name gives no word. An extension may have any name, so words from names cannot be
the border (cinatra#5060).

Each of these fields is read by itself. A field that is missing or of another type, such as a
`displayName` that is `null`, gives no word and does not fail the check; the other fields are still
read. The product judges the manifest, not this check.

### Which texts are read

Files ending in `.tsx` or `.ts`, from the same folders and with the same exclusions as the source
scan. In a `.ts` file only the quoted string of a key in an object literal is read.

- The plain text between JSX tags or braces, but not in `<style>` and `<script>`.
- A string or a template in the braces of a JSX child (`<p>{"..."}</p>`), but not in `<style>` and
  `<script>`, and in the braces of a JSX attribute with one of the names below (`label={"..."}`).
  It is read when it is the whole expression or a branch of a condition: both results of
  `a ? b : c`, the right side of `a && b`, both sides of `a || b` and `a ?? b`, one inside the other
  too, with or without parentheses. The part that is tested is not read. Of a template with `${...}` each
  fixed part is read by itself.
- A quoted string that is the whole value of a JSX attribute (`label="..."`) or of a key in an
  object literal (`label: "..."`) with one of these names: `title`, `subtitle`, `heading`,
  `label`, `description`, `placeholder`, `hint`, `tooltip`, `caption`, `blurb`, `badge`,
  `message`, `text`, `body`, `error`, `alt`, `aria-label`, `aria-description`,
  `aria-roledescription`, `aria-placeholder`, `aria-valuetext`, or a name that ends in `Title`,
  `Label`, `Description`, `Placeholder`, `Message` or `Text`.

Each such text is read by itself; it is never joined with the text beside it. Three things in it
are not read:

- a run of characters without a space that holds `://` or `@`: an address, a handle, a package
  name or an email address. A path without these signs, such as `/campaign`, is text;
- a run that touches a `{...}` or a `${...}` with no space or line break between, because the braces can hold
  more of the word: `campaign{ending}`, `@{scope}/campaign`, `` `${prefix}campaign` ``. So it is on the inner side too: in
  `<p>pre{"campaign"}</p>` the string touches the text. A run on the line before or after braces is read.
  A string or template of white space alone in braces, such as `{" "}`, is a space and touches nothing;
- a run that holds anything written like an entity, `&`, a name or number and `;`, such as `voyage&rsquo;s`.
  In JSX text and in a quoted attribute six of them are a space: `&nbsp;`, `&#160;`, `&#xA0;`, `&ensp;`, `&emsp;`
  and `&thinsp;`.

A tag ends a run.

### When a word counts

A word counts in upper and lower case, only in the form that was declared, and only as a whole
word: a letter of any script, a digit or an underscore beside it, or an accent behind it, continues it. Between
the words of a phrase stands white space or one hyphen. Where two words overlap, the one that
starts first counts, and of two that start together the longer. The report and the recorded list
name the declared word in lower case. A text with escapes, such as `\n` in a
template, is reported at the line where it starts.

### General words

Some declared words are also words of core or of ordinary English. They pass in the form given
here. The list stands with its reasons in `scripts/audit/lib/family-words.mjs`
(`GENERAL_WORDS`). It only permits words. A pack never has to be added to it or to declare
anything for it.

| Word | Reason |
|---|---|
| artifact | core keeps artifacts of every type and has a page for them |
| run | core runs agents and shows each run |
| connector | a kind of extension that core installs and lists |
| thread | a conversation in core's chat |
| audit | core's own audit log |
| profile | the profile of a person or a vendor |
| recipient | who receives an invitation or an email that core sends |
| body | ordinary English for the main part of a text |
| contract | ordinary English for an agreed form between two programs |
| screenshot | ordinary English for a picture of a screen |
| guide | ordinary English for instructions |
| post | also a verb and an HTTP method |
| contact | also a verb, as in "Contact your administrator" |
| company | ordinary English, as in "Company name" |

### Next stage

Not read:

- Other forms of a word: the plural of a declared singular and the singular of a declared plural; a
  name without its last "Artifacts" or "Records", so "Drupal Artifacts" does not give "Drupal"
  (cinatra#9019).
- Display names with a letter outside `A`-`Z` and `a`-`z`, such as an accent or another script; with
  a digit, a hyphen or another sign, such as "A/B Test"; with more than one space together or a space
  at an end.
- Types in another form than `@vendor/pack:name`; record names with a capital letter, a digit, `_` or more than one hyphen together.
- `Id` keys of several words (`shellLogId`, `shell_log_id`), with a capital at the start, an accent or
  a digit, or with `ID`; and `Id` keys deeper in a schema.
- Spellings on the screen: a phrase with another dash in it; a word or phrase with an invisible sign
  in it.
- Texts in `.tsx` files: strings joined with `+`; a string or a condition inside a `${...}`; a run that
  touches braces with no space or line break between, also braces that hold only a comment; a run that
  holds an entity; a phrase over two texts, over an element or over an entity that is no space; strings in
  lists; texts that come from a variable, a default value or a function call; a text under an attribute or
  key with another name, such as an error code; a value with `as` or `satisfies`.
- Values of a key in `.tsx` and `.ts` files that are no plain quoted string: a template, a condition, a value
  in parentheses; a computed key; a class field; an assignment.
- Other places: files with another ending, such as `.mts` or `.js`; other texts in `.ts` files; prompts, except
  under a key named above; and strings that are arguments of a call, such as a toast, an error or a tool
  registration. An object in such a call is read by the names above.

## The recorded list

`core-declared-value-gate.recorded.json` records a count and an issue for
each kind, file and value. For a tool, the value is its full name.

The list must say `"stage": 6`. It may be empty. Stage 5 added the family words. Stage 6 reads
them in braces, on the lines beside braces and in `.ts` files. The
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
