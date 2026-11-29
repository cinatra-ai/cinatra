# Declared text core gate (cinatra#4533, stages 1 to 4)

An extension supplies its own user-facing text, and core renders it. Core code
must not spell, word for word, a sentence that a pinned extension declares.
This gate refuses a new such sentence. The sentences core spells today stay on
a floor that only shrinks.

```
node scripts/audit/declared-text-core-gate.mjs                  # check (exit 0 clean, 1 findings, 2 scanner error)
node scripts/audit/declared-text-core-gate.mjs --write-baseline # lower the floor
DECLARED_TEXT_FLOOR_BASE=<ref> node scripts/audit/declared-text-core-gate.mjs   # also refuse a floor grown against <ref>
```

The test of record is `__tests__/declared-text-core-gate.test.mjs`. It runs in
the root suite (`pnpm test:root`, the job "Perpetual core invariants (loops,
ratchets, unit tiers)"), which clones the pinned extension tree first. On a
CI run without the tree the test fails; on a local run without the tree it is
skipped.

## What the gate reads

**Core side.** Application code: `src/` and every `packages/*/src`, the code
files (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`). The scope, the file list and
the exemptions are those of the application border gate (its exported
`isInScope`, `isExemptFile` and `listScanFiles`): the generator-emitted files,
tests, specs, `__tests__`, `__fixtures__`, `__mocks__`, `test/`, `tests/`,
stories and `.d.ts`. Each module is parsed with the TypeScript parser. The
texts read, in any position:

- a string literal;
- a template literal without a substitution;
- a JSX text.

**Extension side.** Every package that the two locks
(`cinatra-required-extensions.lock.json`, `cinatra-dev-extensions.lock.json`)
and `cinatra.devExtensions` pin (`pinnedPackageNames` of
`lib/border-words.mjs`), found under `extensions/` by its manifest name
(`discoverExtensionDirs` of the produces gate). In each package, the string
values (never the keys) of these JSON declarations (stage 1):

- `package.json`: `description` and everything under the `cinatra` field;
- `cinatra/**/*.json`;
- every `*.oas.json` in the package (the HITL steps included).

A test or fixture path is not read: a file with a directory segment
`test`, `tests`, `__tests__`, `fixtures`, `__fixtures__`, `__mocks__` or
`__stubs__` in its path inside the package, or a file whose base name is
`*.test.json`, `*.spec.json` or `*.fixture.json` (also before `.oas.json`:
`*.test.oas.json`, `*.spec.oas.json`, `*.fixture.oas.json`). `node_modules/`
and dot directories are not read either. The package's own `package.json` is
always read.

**Extension code (stage 2).** In the same packages, the code files (`.ts .tsx
.mts .cts .js .jsx .mjs .cjs`) under the package's `src/` and `cinatra/`
folders (`isExtensionCodePath`). Each file is parsed with the TypeScript
parser, and the gate reads what it reads on the core side: a string literal, a
template literal without a substitution, a JSX text. A test or fixture path is
not read: the same rule as above, extended with the code test forms that the
pinned tree has, `*.test.ts` and `*.test.tsx` (the tree has no `*.spec.*` code
file and no test file with another extension). Declaration files (`.d.ts`,
`.d.mts`, `.d.cts`) are not read. `node_modules/` and dot directories are not
read.

**Extension skills Markdown (stage 3).** In the same packages, every `.md`
file under the package's top-level `skills/` folder (`isExtensionSkillPath`:
`skills/<skill>/SKILL.md` and its `references/**/*.md`), not a test or fixture
path (the directory segments above, or a base name `*.test.md`, `*.spec.md`,
`*.fixture.md`). Only the front matter is read (`skillFrontMatterTexts`): a
first line `---` opens it, the next line `---` closes it. It is parsed with the
`yaml` package and must be a key/value mapping. Every string value in it, at
any depth (`name`, `description`, the strings under `metadata`), is compared
whole and as written. A file without a first line `---` has no front matter
and contributes nothing (the `references/` form). Of the Markdown body, stage
4 reads one unit.

**Extension skills Markdown body (stage 4).** The same files as stage 3 (the
test and fixture skips included). One unit of the body is read
(`skillBodyLineTexts`): the leading sentence of a plain body line. The body is
every line after the front matter (the whole file when it has none).

A plain body line (`isPlainBodyLine`) is a line that:

- is outside a top-level fence;
- is not blank and has no leading whitespace;
- does not start with a block marker character: `#`, `>`, `-`, `*`, `+`, `|`,
  `<`, a backtick, `~`, `=`, or digits followed by `.` or `)`;
- contains none of the inline mark characters `*`, `_`, a backtick, `[`, `]`,
  `<`, `|`, `\`;
- is not directly above a Setext underline: the next line, with up to three
  leading spaces and optional trailing whitespace, is only `=` characters or
  only `-` characters. Any such next line counts, so the line is a heading's
  text. A line with a blank line between it and a following `---` is still
  read (that `---` is a thematic break);
- starts a paragraph: the line directly before it is blank (empty or
  whitespace only), or it is the first line of the body (directly after the
  front matter's closing `---`, or the first line of a file without front
  matter). A line whose previous line is anything else (a quote line, a list
  item, a heading, a table row, a fence's closing line, an indented line,
  another text line) is a lazy continuation or a later line of a paragraph and
  is not read; this is never an error.

Its whitespace is collapsed, and its leading sentence (`leadingSentence`) is
the text up to and including the first `.` that a space follows. A line without
such a `.` is its own leading sentence. That text is compared whole, as a front
matter value is. No mark is removed and no line is joined to the next.

Why the leading sentence and not the whole line: the one match in the real
tree is core's literal "You are the Cinatra AI assistant." (the first line of
`CINATRA_ASSISTANT_PERSONA` in
`src/lib/assistant-runtime/cinatra-assistant-config.ts`). The skills Markdown
of `@cinatra-ai/chat-assistant-core-skill` spells it as the first sentence of
a longer plain line. The whole line equals no core text.

Top-level fences: a line that starts at column 0 with three or more backticks
or tildes opens a fence (a backtick opener has no further backtick on its
line). The next line that starts at column 0 with at least as many of the same
character, and nothing else after them, closes it. The lines between are not
read. A fence in a quote or a list item needs no handling: its lines start with
`>`, a list marker or whitespace, so none of them is a plain body line.

Not read (a next stage, never an error): headings, quotes, list items, table
rows, indented lines, lines with an inline mark, the sentences of a line after
its first, every line that does not start a paragraph (a lazy continuation of a
quote or a list item, and every later line of a paragraph that wraps over
several lines), and a wrapped paragraph as a unit.

Over the 52 skills Markdown files of the pinned tree, 167 plain body lines
start a paragraph and are read. The leading sentences of 146 of them pass the
counting rule below (116 distinct texts).

A form not read yet is a scanner error naming the file: front matter that is
never closed, does not parse or is not a mapping; a top-level fence that is
never closed (stage 4).

## The comparison

Both sides collapse every run of whitespace to one space and trim. A text
counts only with at least 20 characters, at least 4 words, a capital letter and
no template syntax (`{{`, `}}`, `${`, `{%`, `%}`, `<%`, `%>`). A core text
matches when it is equal to a counted declared text. A core text equal to a
text of the JSON declarations is a `matches` entry; a core text equal only to a
literal of the extension code is a `codeMatches` entry; a core text equal only
to a front matter value of the skills Markdown is a `skillMatches` entry; a
core text equal only to the leading sentence of a plain body line is a
`skillBodyLineMatches` entry. Every stage applies the same counting rule to
the extension side, so a short plain line (for example "Done.") that equals a
core literal is no match.

## Fail closed

Each of these is a scanner error (exit 2), never a pass:

- no pinned package;
- no extension package under `extensions/`;
- a pinned package not found under `extensions/` by its manifest name;
- two directories that name one pinned package;
- an unreadable manifest or directory, or a declaration file that does not parse;
- an extension code file that is unreadable or does not parse (the error names the file);
- a skills Markdown file that is unreadable or in a form not read yet (the error names the file);
- a pinned tree that declares no counted text;
- a core module that does not parse;
- a missing or unreadable floor file.

## The floor

`declared-text-core-gate.baseline.json` holds the matches, key
`<file> :: <text>` with its count, in four sections: `matches` (the JSON
declarations, stage 1), `codeMatches` (the extension code, stage 2),
`skillMatches` (the skills Markdown front matter, stage 3) and
`skillBodyLineMatches` (the skills Markdown body unit, stage 4). An entry of
`skillBodyLineMatches` is `{ "count": n, "reason": "..." }`: the reason says
why core still spells the text. An entry without a reason, or with an empty
one, fails ("unreasoned").

- In each section, a new key or a grown count fails.
- A key whose count fell is stale and fails until `--write-baseline` lowers it.
- `--write-baseline` never raises the floor.
- With `DECLARED_TEXT_FLOOR_BASE=<ref>`, or on a pull request's run
  (`GITHUB_BASE_REF`), the shared floor base guard (`lib/floor-base-guard.mjs`)
  also refuses a committed floor that grew against the base. A base that holds
  neither the floor nor the gate is the introducing change.
- The `codeMatches` section follows the pattern of `LATER_CLASSES` in
  `agent-extension-code-gate.mjs`: a base floor without the section (its gate
  does not read extension code) seeds it once, in the change that widens the
  reading. When the section is on the base, it only shrinks like `matches`, and
  a head floor that drops it fails ("the section is removed"). `matches` is
  compared with the base in every case, so a stage 1 entry can never be added
  together with the seed. The `skillMatches` and `skillBodyLineMatches`
  sections follow the same rule, and a section already on the base is compared
  with it when another is seeded. A changed reason is not growth.
- `--write-baseline` writes a section that the floor does not hold yet from the
  live scan (a floor without `codeMatches`, `skillMatches` or
  `skillBodyLineMatches`), and ratchets every other section down. A seeded
  `skillBodyLineMatches` entry gets a reason that names the declaring package
  and asks for the real reason; a lowered entry keeps its reason.

On `main` when stage 1 was introduced, the floor is empty: no core text equals
a text in the JSON declarations of the pinned tree. The matches that
cinatra#4533 names come from the extensions' own code literals. Stage 2 seeds
`codeMatches` with 46 keys (56 occurrences) in 21 core files over the 118
pinned packages (513 extension code files). The rule is exact, so the seed
also holds generic texts that both sides spell on their own (for example
"Could not submit. Please try again.", "Unable to save the connection."), two
SVG path strings that meet the counting rule, and fragments of error texts
that the source splits over several literals.

Stage 3 seeds `skillMatches` empty: over the 52 skills Markdown files of the
pinned tree, no core text equals a whole front matter value.

Stage 4 seeds `skillBodyLineMatches` with 1 key:
`src/lib/assistant-runtime/cinatra-assistant-config.ts :: You are the Cinatra AI assistant.`
(count 1, declared by `@cinatra-ai/chat-assistant-core-skill`). Core holds it
as the first line of its fallback persona, used only when the
`chat-assistant-core` SKILL.md body cannot be resolved.

## Next stage

- The rest of the skills Markdown body: the sentences of a plain line after
  its first, whole multi-sentence lines, wrapped paragraphs as a unit and
  their later lines, lazy continuation lines of quotes and list items,
  headings, quotes, list items, table rows and cells, lines with inline marks
  (with the marks removed), indented lines, top-level fences indented by
  one to three spaces, and Setext headings whose text spans several lines.
- Markdown of an extension outside its top-level `skills/` folder (README,
  CHANGELOG, `docs/`), if a stage needs it.
- The skills Markdown that core ships itself (`packages/*/skills/*/SKILL.md`)
  as a core-side source.
- The step "Border floors — base guard" of `gates-pnpm` in
  `.github/workflows/gates.yml` (a workflow change).
- The admission of an advanced pin: a new match whose core file is unchanged
  at the base.

## Stated limits

- A sentence that core assembles from pieces, or holds with a substitution,
  is not read.
- A sentence that differs by one character (punctuation, a trailing word) is
  not a match.
- In the skills Markdown, a core text that equals only part of a front matter
  value (one sentence of a longer description) is not a match.
- In the skills Markdown body, only the leading sentence of a plain line is
  read. A line reworded, or given an inline mark or a block marker on purpose,
  escapes the unit; this is not caught.
- A top-level fence indented by one to three spaces is not known as a fence:
  its lines at column 0 that start a paragraph would be read as plain lines.
- In a Setext heading whose text spans several lines, only the line directly
  above the underline is known as heading text; its first line, which starts
  the paragraph, would be read.
- A top-level fence still open at the end of a file is valid Markdown (it runs
  to the end), but the gate refuses it as a form not read yet; the pinned tree
  has none.
