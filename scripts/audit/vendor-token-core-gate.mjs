#!/usr/bin/env node
// Vendor-token core gate (cinatra#973 — epic cinatra-ai/cinatra#978).
//
// DOCTRINE (epic #978): core owns integration MECHANISM, never integration
// VENDOR CODE. The pinned-empty lexeme gates (core-extension-import-ban,
// core-extension-instance-coupling-ban) block core from importing/naming
// extension PACKAGES — but nothing failed a PR that added a new
// vendor-specific FILE, ROUTE SEGMENT, or IMPORT EDGE in core that names the
// vendor directly rather than its extension package (PR #969 proved the gap:
// a vendor-literal route mirroring a superseded twin passed every gate).
//
// WHAT THIS GATE SCANS. Core source under `src/` + `packages/` for the vendor
// words (see THE WORDS below), in exactly the three surfaces the gap analysis named:
//   - FILE PATHS (filenames AND directory/route segments — a Next.js route
//     dir like `src/app/api/webhooks/<vendor>/` is a path segment hit for
//     every file under it);
//   - IMPORT SPECIFIERS (static import/export-from, side-effect imports,
//     dynamic `import()`, `require()`) after lexical comment stripping.
// It deliberately does NOT scan arbitrary string/JSX/prompt literals — the
// instance-coupling gate owns extension-package lexemes there, and vendor
// WORDS in UI copy ("Publish to WordPress") are not code coupling.
//
// SHAPE. The same shrink-only no-new-rot ratchet the repo uses elsewhere
// (exdev-rename-gate, host-peer-value-import-ban): a committed baseline
// enumerates TODAY'S residual vendor floor (the epic #978 clusters — the
// vendor API-client layer, vendor-literal routes/pages, the blog vendor
// lifecycles, the wp-drupal wire-contract residue, dev-auto-setup blocks).
// The floor only ever SHRINKS:
//   - a NEW vendor-token occurrence (new key, or a grown count on an existing
//     key) fails CI immediately;
//   - a REMOVED occurrence makes the committed baseline STALE and fails CI
//     until `--write-baseline` ratchets the floor down (no silent headroom a
//     later PR could grow back into);
//   - `--write-baseline` REFUSES to write a baseline that grows any key vs
//     the committed one;
//   - the VENDOR_TOKEN_BASE monotonic guard refuses a committed baseline that
//     grew vs the base branch (no regenerate-to-pass), failing CLOSED on
//     flag-like or unresolvable refs.
// ONE growth is admitted, by `--write-baseline` run with VENDOR_TOKEN_BASE set
// and by the base guard (the application border gate's class 1 admission): a
// NEW key whose file is BYTE-IDENTICAL at the base reference — the code did
// not change, only the words did (a pinned pack newly declaring a word core
// already spells). A key already on the floor never grows this way.
//
// SANCTIONED SURFACES (enumerated in scripts/audit/extension-coupling-gates.md,
// per the epic #978 categories (a)-(e)) are excluded from the scan:
//   - the generator-emitted manifest tree (the EXPLICIT file list shared with
//     the coupling gates — never a directory prefix);
//   - `packages/sdk-extensions/` (frozen ABI type contracts, e.g. the
//     google-oauth-connection / nango-system wire contracts; its own gates
//     pin that surface);
//   - `packages/connectors-catalog/` (the ONE sanctioned hand-maintained
//     slug -> packageId identity catalog);
//   - `packages/agents/src/reserved-workspace-slugs.ts` (reserved-slug
//     identity data);
//   - tests/mocks and docs (`*.md`) — category (d), the surfaces that police
//     and document the boundary.
// The dev/required extension locks live at the repo root and `docker/`
// fixtures outside the scan roots, so they need no carve-out here.
//
// THE WORDS (cinatra#4848). This gate names no word. It reads the `vendor`
// list of lib/border-words.mjs: the union of the `cinatra.borderWords.vendor`
// words the pinned extensions declare in their own manifests and the
// temporary, shrink-only bridge scripts/audit/border-words-bridge.json (the
// words no pack declares yet). A malformed declaration, a word both in the
// bridge and declared, a bridge that grew against VENDOR_TOKEN_BASE, a word
// that left the bridge against it without a pinned pack declaring it as a
// vendor word, a pinned pack without the declaration that the bridge's
// shrink-only `packages` list does not name (a newly pinned or renamed pack,
// or one that dropped its declaration), and a `packages` list that grew
// against VENDOR_TOKEN_BASE each fail; an absent extension tree or a pinned package not
// found in it is a scanner error (exit 2). The
// non-goals of epic #978 stay non-goals by declaration: `nango` (the
// credential-broker MECHANISM) and the LLM-provider names are words no pack
// declares as a vendor word.
//
// THE SDK'S EXPORTED NAMES (cinatra#4875, class `sdk-name-with-extension-word`).
// `packages/sdk-extensions/` is excluded from the path scan above, so a port
// contract named for a family or a vendor passed every gate. This class reads
// the names a pack can import from the two SDK packages the conformance gate
// lets a pack depend on (SDK_PACKAGE_DIRS). The scope is deliberately narrow
// and fails closed: of each package's `exports` map it reads only the two
// entry forms the SDK packages use:
//  (A) a string target to a TypeScript source file (`./src/x.ts`, `.tsx`;
//      not a declaration file) that exists: that file is the entry;
//  (B) a conditions object with exactly the keys `types` then `default`, both
//      string targets to existing files, `types` a declaration file (`.d.ts`,
//      `.d.mts`, `.d.cts`): the `types` file is the entry.
// Every other form (a root conditions object, another condition name, a
// fallback array, a null, a subpath pattern, an extensionless or JavaScript
// string target, a missing file) is a scanner error "export form not read yet"
// naming the package and the subpath (exit 2): a form the rule does not read
// never passes unread. For form (B) the names come from the declaration file;
// names that only the JavaScript file exports at run time are not read.
// The entry files are read by the TypeScript type checker
// (`getExportsOfModule`) in a program with the root tsconfig.json's compiler
// options: named exports, re-exports by their exported name, the names
// `export *` brings, a namespace export by its own name only, type-only
// exports; a declaration file that is no module is read through the ambient
// modules it declares. The export named `default` (`export default` of any
// expression or declaration, `export { X as default }`, `export { default }
// from`, `export =`) is not read in this stage: a consumer chooses the import
// name of a default export itself, so its declared name is not a name a pack
// must spell. It is skipped silently and nothing about it is resolved. A
// NAMED export of another module's default (`export { default as X } from`)
// is read by its exported name X. Only TOP-LEVEL names
// are read, never members. A name is split into words (camelCase, PascalCase,
// acronym runs, digits, `_` and `-`) and is a finding when one word, or a run
// of consecutive words written together, equals a border word of either list
// (whole words, case-insensitive). An `export ... from` or an exported name
// that does not resolve is a scanner error. Today's findings are
// recorded, one per entry specifier, name and matched word
// (`<specifier> :: <name> :: <word>`), each with a reason, in the baseline's
// `sdkNames`; a name with a word not recorded for it fails (a new name, or a
// recorded name that gains a word), a recorded word no longer matched fails (stale),
// and the record only shrinks against VENDOR_TOKEN_BASE through the shared
// floor base guard (lib/floor-base-guard.mjs). The section is never removed: a
// head baseline without the `sdkNames` property fails, also when it would be
// empty (an empty section is `{}`). The one-time seed applies only when the
// BASE baseline has no `sdkNames` property, so it cannot recur.
//
// THE SDK'S SUBPATH NAMES (cinatra#4875, stage 2 of the same class). A pack
// imports an SDK surface by its subpath, so a subpath named for one
// extension's vendor or domain is the same crossing as an exported name. Of
// each SDK package's `exports` map this stage reads only the KEYS of the
// top-level object (`"./<subpath>"`); the key `"."` has no name and is
// skipped; targets are not read (their forms stay stage 1's). An unreadable
// manifest, or an `exports` that is not an object, is a scanner error naming
// the package. The leading `./` is stripped, the rest split on `/` into
// segments, and each segment split and matched as a name above (one word, or
// a run of words written together within a segment). Today's findings are
// recorded in the baseline's `sdkSubpaths` (`<package> :: <subpath> ::
// <word>`, a reason each), with the same list logic as `sdkNames`
// (checkRecordedSection): new fails, stale fails, no reason fails,
// shrink-only against VENDOR_TOKEN_BASE, never removed, seeded once when the
// base baseline has no `sdkSubpaths` property.
//
// THE SDK'S INTERFACE AND CLASS MEMBER NAMES (cinatra#4875, stage 3, class
// `sdk-member-with-extension-word`). A pack spells the members of a contract
// it implements or reads, so a member named for one extension's vendor or
// domain is the same crossing as an exported name. (Stage 3 was to read the
// declared names of default exports; a reading of 2026-11-28 found none of the
// 1258 top-level exports of the two SDK packages is a default export, so this
// stage reads the member names instead.) For every top-level export stage 1
// reads (same entries, same program, same resolution, the export named
// `default` and `export =` still not read), every INTERFACE or CLASS
// declaration of the symbol it resolves to is read, all declarations of a
// merged interface included; a declaration in a file under node_modules is not
// (a re-exported third-party type is no core name). Of each declaration only
// the members written in its body are read, and only the forms the SDK uses:
// in an interface a property signature or a method signature, in a class a
// property declaration or a constructor (no name of its own); the member name
// must be a plain identifier. Every other member form (a call, construct or
// index signature, a class method, accessor or static block, a constructor
// parameter property) and every other name form (a string, numeric, computed
// or `#private` name) is a scanner error "member form not read yet" naming
// the entry specifier, the export and the member (exit 2). The member name
// alone is split and matched as a name above (the export's own name is stage
// 1's). Today's findings are recorded in the baseline's `sdkMembers`
// (`<specifier> :: <export>.<member> :: <word>`, a reason each), with the same
// list logic as `sdkNames` (checkRecordedSection): new fails, stale fails, no
// reason fails, shrink-only against VENDOR_TOKEN_BASE, never removed, seeded
// once when the base baseline has no `sdkMembers` property.
// Stated limits of stage 3 (not read; a change has to do something unusual to
// use them): inherited members (an interface's `extends` base is read only
// when it is itself an exported interface or class), members of an object
// type written in a type alias (`export type X = { ... }`; stage 4 below reads
// a directly literal one), of an enum, of an
// exported const object or class expression, of a namespace, nested object
// type members (`a: { zorbId: string }`; stage 7 below reads one directly
// literal level), parameter names, and type parameter
// names.
//
// THE SDK'S TYPE-ALIAS OBJECT MEMBER NAMES (cinatra#4875, stage 4, class
// `sdk-type-member-with-extension-word`). A pack spells the members of an
// object type it implements or reads, whether the SDK writes it as an
// interface or as `export type X = { ... }`. For every top-level export stage
// 1 reads (same entries, same program, same resolution), every TYPE ALIAS
// declaration of the symbol it resolves to is read when its type node is,
// directly, an object type literal; a declaration under node_modules is not.
// Of the literal only its own members are read: a property signature or a
// method signature whose name is a plain identifier, a string literal (read
// by its text) or a computed name whose expression the type checker gives a
// string literal type (read by that value: `[EMAIL_SEND_CAPABILITY]: X` is the
// key `email-send` a pack writes; the real SDK keys its capability map this
// way); an index signature has no member name and is skipped. Every other
// member form (a call or construct signature, a get or set accessor
// signature) and name form (a numeric literal, a computed name of no string
// literal type) is a scanner error "member form not read yet" naming the entry
// specifier, the export and the member (exit 2). The member name alone is
// split and matched as a name above. Today's findings are recorded in the
// baseline's own section `sdkTypeMembers` (`<specifier> :: <export>.<member>
// :: <word>`, a reason each), with the same list logic as `sdkNames`
// (checkRecordedSection): new fails, stale fails, no reason fails, shrink-only
// against VENDOR_TOKEN_BASE, never removed, seeded once when the base baseline
// has no `sdkTypeMembers` property.
// Next stage (not read by stage 4; such an alias passes untouched, it is no
// error): an alias whose type is not directly an object type literal (a union,
// stage 5 below reads its direct literal operands; an intersection, stage 6
// below reads its direct literal operands; a mapped,
// conditional, indexed-access, function, array or
// tuple type, a type reference with or without type arguments, a
// parenthesized literal, a keyword type), object type literals nested inside a
// member's type (stage 7 below reads one directly literal level) or inside
// another type, and the parameter names of an index
// signature or a method signature.
// Stated limit: a change that wants to evade this stage can write the same
// object type in one of the shapes above (for example `{ ... } & {}`); that is
// deliberate evasion, not an ordinary change, and does not block.
//
// THE SDK'S UNION-ALIAS OBJECT MEMBER NAMES (cinatra#4875, stage 5, class
// `sdk-union-member-with-extension-word`). The SDK writes many result and
// outcome types as a union of object literals (`export type R = { ok: true;
// value: X } | { ok: false; error: string }`); a pack spells their members.
// On main this is the most frequent alias shape stage 4 does not read (25
// exported aliases with an object literal operand, against 8 intersections).
// For every top-level export stage 1 reads (same entries, same program, same
// resolution), every TYPE ALIAS declaration of the symbol it resolves to is
// read when its type node is, directly, a union type; a declaration under
// node_modules is not. Of the union only its DIRECT operands that are object
// type literals are read, each with stage 4's member reading unchanged
// (typeLiteralMemberNames: the same member and name forms, the same "member
// form not read yet" scanner error, exit 2). A member name found in several
// operands is one finding. An alias that is directly an object type literal
// is stage 4's and is not read here. Today's findings are recorded in the
// baseline's own section `sdkUnionMembers` (`<specifier> :: <export>.<member>
// :: <word>`, a reason each), with the same list logic as `sdkNames`
// (checkRecordedSection): new fails, stale fails, no reason fails, shrink-only
// against VENDOR_TOKEN_BASE, never removed, seeded once when the base baseline
// has no `sdkUnionMembers` property.
// Next stage (not read by stage 5; such an operand or alias passes untouched,
// it is no error): union operands that are not object type literals (a type
// reference, a keyword or literal type, a parenthesized literal, a nested
// intersection such as `({ a: X } & B)`, a mapped, function, array or tuple
// type), an alias whose type is an intersection with object literal operands
// (8 on main; stage 6 below reads them), object type literals nested inside a
// member's type (23 aliases on main), and a parenthesized alias type (0 on
// main).
// Stated limit: a change that wants to evade this stage can wrap an operand in
// parentheses or write it as a named type; that is deliberate evasion, not an
// ordinary change, and does not block.
//
// THE SDK'S INTERSECTION-ALIAS OBJECT MEMBER NAMES (cinatra#4875, stage 6,
// class `sdk-intersection-member-with-extension-word`). The SDK extends a
// named type with extra members as an intersection (`export type X = Base & {
// extra: string }`); a pack spells those members. The exact twin of stage 5
// with the union replaced by the intersection, read by the same function
// (scanSdkAliasOperandMemberNames): for every top-level export stage 1 reads
// (same entries, same program, same resolution), every TYPE ALIAS declaration
// of the symbol it resolves to is read when its type node is, directly, an
// intersection type; a declaration under node_modules is not. Of the
// intersection only its DIRECT operands that are object type literals are
// read, each with stage 4's member reading (typeLiteralMemberNames: the same
// member and name forms, the same "member form not read yet" scanner error,
// exit 2) with ONE difference: a computed key of a `unique symbol` type is
// skipped here, not refused. That key is the phantom brand of `string & {
// readonly [Brand]: true }` (the real SDK brands ConnectorVendorKey this way);
// it has no text a pack writes as a member name, and refusing it would fail
// main. Stages 4 and 5 keep refusing it. A plain `symbol` key is still refused.
// A member name found in several operands is one finding. An
// alias that is directly an object type literal is stage 4's, one that is
// directly a union is stage 5's; neither is read here. Today's findings are
// recorded in the baseline's own section `sdkIntersectionMembers`
// (`<specifier> :: <export>.<member> :: <word>`, a reason each), with the same
// list logic as `sdkNames` (checkRecordedSection): new fails, stale fails, no
// reason fails, shrink-only against VENDOR_TOKEN_BASE, never removed, seeded
// once when the base baseline has no `sdkIntersectionMembers` property. On
// main it reads 9 exported intersection aliases with a direct object literal
// operand (10 entry/export pairs, one alias reached through two entries) and
// 44 entry/export/member names, plus the one brand key above (skipped); none
// carries a
// border word, so the section is seeded empty.
// Next stage (not read by stage 6; such an operand or alias passes untouched,
// it is no error): intersection operands that are not object type literals (a
// type reference with or without type arguments, a keyword type, a
// parenthesized literal, a nested union such as `({ a: X } | B)`, a mapped,
// function, array or tuple type), object type literals nested inside a
// member's type, and a parenthesized alias type.
// Stated limit: a change that wants to evade this stage can wrap an operand in
// parentheses or write it as a named type; that is deliberate evasion, not an
// ordinary change, and does not block.
//
// THE SDK'S NESTED OBJECT MEMBER NAMES (cinatra#4875, stage 7, class
// `sdk-nested-member-with-extension-word`). A pack spells the members of an
// options or metadata object the SDK writes inline as a member's type
// (`export interface A { options: { vendorKey: string } }`, `export type B = {
// meta: { x: number } }`). For every member stage 3 reads (an exported
// interface or class) and every member stage 4 reads (an exported alias that
// is directly an object type literal), same entries, same program, same
// resolution, same node_modules exclusion, this stage reads the object type
// literal written DIRECTLY as that member's type, one level only: a property
// signature (interface, literal) or property declaration (class) whose type
// node is a TypeLiteral; the member's own `?` and `readonly` modifiers do not
// change the type node and are read. The outer member is named as its stage
// names it, through that stage's own reader unchanged (a form it refuses is
// refused here with the same error). The inner literal is read by stage 4's
// reader with its defaults (typeLiteralMemberNames: the same member and name
// forms, the same "member form not read yet" scanner error naming
// `<export>.<member>` and the inner member, exit 2; a `unique symbol` key is
// refused here, as in stages 4 and 5). Only the inner member name is split
// and matched. Today's findings are recorded in the baseline's own section
// `sdkNestedMembers` (`<specifier> :: <export>.<member>.<inner> :: <word>`, a
// reason each), with the same list logic as `sdkNames` (checkRecordedSection):
// new fails, stale fails, no reason fails, shrink-only against
// VENDOR_TOKEN_BASE, never removed, seeded once when the base baseline has no
// `sdkNestedMembers` property. On main it reads 37 entry/export/member pairs
// (14 from stage 3, 23 from stage 4; 24 source members, some reached through
// two entries) with 100 inner member names; none carries a border word, so the
// section is seeded empty.
// Next stage (not read by stage 7; such a type passes untouched, it is no
// error): a literal one step away from the member's type node (an array of
// literals `{ ... }[]`, 4 on main; `Array<{ ... }>`, 19; stage 8 below reads
// both; a union containing a
// literal, 9; a parenthesized, intersection or `readonly` operator type, 0), a
// method signature's return type literal (11) or parameter literal, a literal
// inside the inner literal (3), and member literals inside the operand
// literals of union and intersection aliases (stages 5 and 6 are no source).
// Stated limit: a change that wants to evade this stage can write the inner
// object as a named type or in one of the shapes above; that is deliberate
// evasion, not an ordinary change, and does not block.
//
// THE SDK'S ARRAY ELEMENT OBJECT MEMBER NAMES (cinatra#4875, stage 8, class
// `sdk-array-element-member-with-extension-word`). A pack spells the members
// of the list items the SDK writes inline as a member's type (`export
// interface A { items: { vendorKey: string }[] }`, `export type B = { rows:
// Array<{ x: number }> }`). For every member stage 3 reads (an exported
// interface or class) and every member stage 4 reads (an exported alias that is
// directly an object type literal), same entries, same program, same
// resolution, same node_modules exclusion, this stage reads the ELEMENT literal
// of an array written DIRECTLY as that member's type, in exactly these forms:
// a property signature (interface, literal) or property declaration (class)
// whose type node is (a) an ArrayType whose element type is an object type
// literal (`{ ... }[]`), (b) the `readonly` type operator directly around such
// an ArrayType (`readonly { ... }[]`), or (c) a type reference whose name is the
// plain identifier `Array` or `ReadonlyArray` with exactly one type argument
// that is an object type literal (`Array<{ ... }>`). The member's own `?` and
// `readonly` modifiers do not change the type node and are read. The outer
// member is named as its stage names it, through that stage's own reader
// unchanged (stageSourceMembers, as stage 7). The element literal is read by
// stage 4's reader with its defaults (typeLiteralMemberNames: the same member
// and name forms, the same "member form not read yet" scanner error naming
// `<export>.<member>[]` and the inner member, exit 2; a `unique symbol` key is
// refused, as in stages 4, 5 and 7). Only the inner member name is split and
// matched. A literal written directly as the member's type is stage 7's and
// is not read here. Today's findings are recorded in the baseline's own
// section `sdkArrayElementMembers` (`<specifier> :: <export>.<member>[].<inner>
// :: <word>`, a reason each), with the same list logic as `sdkNames`
// (checkRecordedSection): new fails, stale fails, no reason fails, shrink-only
// against VENDOR_TOKEN_BASE, never removed, seeded once when the base baseline
// has no `sdkArrayElementMembers` property. On main it reads 23
// entry/export/member pairs (13 source members, some reached through two
// entries: 2 members of form (a) giving 4 pairs, 11 of form (c) with `Array`
// giving 19 pairs, none with `ReadonlyArray`, none of form (b)) with 53 inner
// member names; none carries a border word, so the section is seeded empty.
// Next stage (not read by stage 8; such a type passes untouched, it is no
// error): a union containing a literal or an array of literals (9 unions with
// a literal on main), a nested array (`{ ... }[][]`, `Array<Array<{ ... }>>`),
// a tuple, a parenthesized element (`({ ... })[]`), `Promise<{ ... }>`,
// `Readonly<{ ... }>` and every other generic, a method signature's return
// type or parameter literal, a literal inside the element literal (for example
// an array member of the element, 1 on main), and element literals of members
// of the operand literals of union and intersection aliases (stages 5 and 6
// are no source).
// Stated limits: `Array` and `ReadonlyArray` are matched by the identifier
// text of the type reference only: a qualified name (`globalThis.Array`) and
// an alias under another name (`type List<T> = Array<T>`, a renamed import)
// are not read, and a locally declared or imported type named `Array` is read
// as if it were the global one (a deliberate disguise). A change that wants to evade this stage can write
// the element as a named type, under such a name or in one of the shapes
// above; that is deliberate evasion, not an ordinary change, and does not
// block.
//
// THE SDK'S PARAMETER OBJECT MEMBER NAMES (cinatra#4875, stage 9, class
// `sdk-parameter-member-with-extension-word`). A pack spells the members of
// the options object it passes to an SDK method (`export interface A {
// find(opts: { vendorKey: string }): R }`). For every member stage 3 reads (an
// exported interface or class) and every member stage 4 reads (an exported
// alias that is directly an object type literal), same entries, same program,
// same resolution, same node_modules exclusion, this stage reads the call
// signature the member declares, in exactly two forms: a method signature
// (interface, literal), and a property signature (interface, literal) or
// property declaration (class) whose type node is directly a function type
// `(…) => …` (the member's own `?` and `readonly` do not change the type
// node). Class methods stay refused by stage 3. Of each signature every
// PARAMETER whose type node is directly an object type literal is read, the
// parameter an identifier or a destructuring pattern alike (`{ a }: { a: X }`
// is the same position; a pattern without a type annotation has no type to
// read); each declared signature of an overload set is read. The outer member
// is named by its stage's own reader unchanged (stageSourceMembers, as stage
// 7). The parameter literal is read by stage 4's reader with its defaults
// (typeLiteralMemberNames: the same member and name forms, the same "member
// form not read yet" scanner error naming `<export>.<member>(<parameter>)` and
// the inner member, exit 2; a destructuring pattern is named `#<position>`; a
// `unique symbol` key is refused). No opt-in is needed: every parameter
// literal on main is in a form that reader reads. Only the inner member name
// is split and matched. The key names the parameter by its 0-based POSITION,
// not its name, so it stays when a parameter is renamed: today's findings are
// recorded in the baseline's own section `sdkParameterMembers` (`<specifier>
// :: <export>.<member>(#<position>).<inner> :: <word>`, a reason each), with
// the same list logic as `sdkNames` (checkRecordedSection): new fails, stale
// fails, no reason fails, shrink-only against VENDOR_TOKEN_BASE, never
// removed, seeded once when the base baseline has no `sdkParameterMembers`
// property. On main it reads 453 entry/export/member signatures (365 method
// signatures from 299 source members, 88 function-typed properties from 67)
// with 471 parameters; 115 entry/export/member/parameter literals (100 source
// parameters; 113 of method signatures, 2 of function-typed properties; none
// destructured) with 305 inner member names, of which 12 carry a border word
// (11 source parameters, one reached through two entries); they are seeded
// with their reasons.
// Next stage (not read by stage 9; such a type passes untouched, it is no
// error): return types in every form (a literal directly, 11 on main;
// `Promise<{ ... }>`, 47; `Promise<Array<{ ... }>>`, 8; other return types
// containing a literal, 17), a parameter whose type is an array, a union or
// a generic containing a literal (4 on main, all generics; 0 arrays, 0
// unions), a literal inside the parameter literal (10 inner members on main),
// the parameter names themselves (471 on main), class methods (refused by
// stage 3), the methods and function-typed properties of union and
// intersection operand literals (stages 5 and 6 are no source; 1 on main),
// and call signatures nested in a member's literal or function type.
// Stated limit: a change that wants to evade this stage can write the
// parameter type as a named type or in one of the shapes above; that is
// deliberate evasion, not an ordinary change, and does not block. A parameter
// moved to another position gives a new key (its old one goes stale).
// (Stage 10 below reads the return types, a literal inside the parameter
// literal and the parameter names in the exact shapes the real code uses.)
//
// THE LAST ROUND (cinatra#4875, stage 10). The owner ruled one last round per
// rule, only for places stages 3-9 do not read where the real code has a
// finding today. Four readings, each its own class and section, each the
// narrowest form that finds those findings; every other shape is NOT read
// and is no error (Next stage below). Each reached literal is read by stage
// 4's reader with its defaults (typeLiteralMemberNames: the same member and
// name forms, the same "member form not read yet" scanner error naming the
// position, exit 2; a `unique symbol` key is refused). The signatures are
// stage 9's (walkSdkCallSignatures, shared: a method signature, or a
// property whose type node is directly a function type, of every member
// stage 3 or 4 reads; each declared signature of an overload set). Every
// section has the list logic of `sdkNames` (checkRecordedSection): new
// fails, stale fails, no reason fails, shrink-only against VENDOR_TOKEN_BASE,
// never removed, seeded once when the base baseline lacks its property.
//  (1) class `sdk-return-member-with-extension-word`, section
//      `sdkReturnMembers`, key `<specifier> :: <export>.<member>().<inner>`:
//      the return type node of each signature, by this grammar and nothing
//      else (returnLiterals): R := `Promise<B>` | B, B := an object type
//      literal | `{ ... }[]` | `Array<{ ... }>` | `ReadonlyArray<{ ... }>` |
//      a union whose operands are each an object type literal, `null` or
//      `undefined`, with at least one literal (its literal operands) |
//      `Record<K, V>` whose V is a literal or such a union. `Promise`,
//      `Array`, `ReadonlyArray` and `Record` are plain identifiers with
//      exactly one (Record: two) type arguments. Real shapes on main:
//      `Promise<{ ... }>`, `Promise<Array<{ ... }>>`, `Promise<{ ... } |
//      null>` and `Promise<Record<string, { ... } | null>>` (the
//      nested-generic case, HostNangoPort.getPrimarySavedConnections).
//  (2) class `sdk-parameter-nested-member-with-extension-word`, section
//      `sdkParameterNestedMembers`, key `<specifier> ::
//      <export>.<member>(#<position>).<inner>.<field>`: of each parameter
//      literal stage 9 reads, a property signature whose type node is
//      directly an object type literal (its own `?` read), one level.
//  (3) class `sdk-union-literal-member-with-extension-word`, section
//      `sdkUnionLiteralMembers`, key `<specifier> :: <export>.<member>.<inner>`:
//      of each property stage 3 or 4 reads (a property signature or
//      declaration), a type node that is directly a union of object type
//      literals, `null` and `undefined` with at least one literal: the
//      literal operands. A directly literal type stays stage 7's.
//  (4) class `sdk-parameter-name-with-extension-word`, section
//      `sdkParameterNames`, key `<specifier> :: <export>.<member>(<parameter>)`:
//      the NAME of each parameter that is a plain identifier; a destructuring
//      pattern has no name and is not read.
// No node is read under two classes: (1) reads return types only, (2) the
// literals one level inside stage 9's parameter literals, (3) union-typed
// properties only (stage 7 takes a direct literal, stage 8 an array), (4)
// names, never types.
// Next stage (not read; such a type passes untouched, no error): a return
// type in any other shape (a union with a non-literal operand, an array of a
// union, a nested array, `Readonly<...>`, `Partial<...>` and every other
// generic, a parenthesized, intersection or function type), a literal inside
// a reached return literal, a literal two levels inside a parameter literal
// or one inside a nested one, a parameter whose type is an array, union or
// generic of a literal, a union of a literal with any other type, a union
// inside a parameter or return literal, type parameter names, class methods
// (refused by stage 3), and members of union and intersection operand
// literals (stages 5 and 6 are no source).
// Stated limits: `Promise`, `Array`, `ReadonlyArray` and `Record` are matched
// by identifier text only (a renamed alias is not read; a local type of that
// name is read as the global one). A change that wants to evade this stage
// can write a type as a named type or in another shape; that is deliberate
// evasion, not an ordinary change, and does not block.
//
// Usage:
//   node scripts/audit/vendor-token-core-gate.mjs                  # --check (default)
//   node scripts/audit/vendor-token-core-gate.mjs --write-baseline # ratchet the floor down
//   VENDOR_TOKEN_BASE=<ref> node ...   # also fail if the committed baseline GREW vs <ref>

import { readFileSync, writeFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripComments } from "./lib/strip-comments.mjs";
import { compareFloorWithBase, isPermitReason, newKeys } from "./lib/floor-base-guard.mjs";
import { PERMANENT_EXEMPT_FILES } from "./lib/extension-reference-classification.mjs";
import {
  BorderWordsError,
  bridgeAtRef,
  bridgeGrowth,
  bridgeShrinkProblems,
  fileUnchangedAtRef,
  loadBorderWords,
} from "./lib/border-words.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const BASELINE_PATH = join(__dirname, "vendor-token-core-gate.baseline.json");

const SCAN_ROOTS = ["src/", "packages/"];

// How a word matches (the words themselves: THE WORDS above). Words shorter
// than SUBSTRING_MIN_LEN match path/specifier sub-tokens EXACTLY (so a
// two-letter word matches `<word>-contract.ts` but never the same letters
// inside a longer token); longer words also match as a SUBSTRING of a segment
// (so a squashed `<word>api.ts` evasion is caught).
const SUBSTRING_MIN_LEN = 5;

/** The vendor words the gate reads under `repoRoot` (declared ∪ bridge). Exported for tests and sibling guards. */
export function vendorWords(repoRoot = REPO_ROOT) {
  return loadBorderWords(repoRoot).words.vendor;
}

// Sanctioned-surface exclusions — enumerated (with rationale) in
// scripts/audit/extension-coupling-gates.md. Prefixes are directory scopes;
// files are exact.
export const EXCLUDED_PREFIXES = Object.freeze([
  "packages/sdk-extensions/",
  "packages/connectors-catalog/",
]);
export const EXCLUDED_FILES = new Set([
  "packages/agents/src/reserved-workspace-slugs.ts",
]);

// Sanctioned IMPORT SPECIFIERS (exact) / specifier prefixes. These are the
// enumerated third-party-package edges that are NOT vendor integration code:
//   - `next/font/google` — the Next.js framework font loader;
//   - `@google/genai` — the LLM-provider SDK consumed by the core-owned
//     packages/llm provider layer (the epic #978 LLM non-goal: LLM providers
//     are core mechanism, not connector vendor code);
//   - `@icons-pack/react-simple-icons/` — brand LOGOS (presentation identity
//     data, the same spirit as the identity-surface exempt class — never
//     logic).
// Everything else keeps counting: a vendor-named FILE added next to these
// imports still fails. Growing these sets is a reviewed change to this gate.
export const SANCTIONED_IMPORT_SPECIFIERS = new Set([
  "next/font/google",
  "@google/genai",
]);
export const SANCTIONED_IMPORT_SPECIFIER_PREFIXES = Object.freeze([
  "@icons-pack/react-simple-icons/",
]);

/** Is an import specifier a sanctioned third-party edge? Exported for tests. */
export function isSanctionedSpecifier(spec) {
  return (
    SANCTIONED_IMPORT_SPECIFIERS.has(spec) ||
    SANCTIONED_IMPORT_SPECIFIER_PREFIXES.some((p) => spec.startsWith(p))
  );
}

const TEST_PATH_RE =
  /(?:\.(?:test|spec)\.[mc]?[tj]sx?$|\/__tests__\/|\/__mocks__\/|\/tests?\/)/;
const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

// Static import / export-from, side-effect import, dynamic import(), require().
// Single/double-quoted specifiers only (a template-literal specifier is not a
// resolvable static edge).
const IMPORT_SPECIFIER_RE =
  /(?:\bfrom\s*|\bimport\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

/** Is `rel` excluded as a sanctioned surface / test / doc? Exported for tests. */
export function isExemptFile(rel) {
  return (
    PERMANENT_EXEMPT_FILES.has(rel) ||
    EXCLUDED_FILES.has(rel) ||
    EXCLUDED_PREFIXES.some((p) => rel.startsWith(p)) ||
    TEST_PATH_RE.test(rel) ||
    rel.endsWith(".md")
  );
}

/**
 * Split a path segment / specifier segment into lowercase sub-tokens on
 * non-alphanumeric AND camelCase boundaries (`acmeApi` -> ["acme",
 * "api"]). Exported for tests.
 */
export function subTokens(segment) {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Does one path/specifier segment carry the vendor token? Exported for tests. */
export function segmentMatchesToken(segment, token) {
  const lower = segment.toLowerCase();
  if (token.length >= SUBSTRING_MIN_LEN && lower.includes(token)) return true;
  return subTokens(segment).includes(token);
}

/** Vendor tokens present in a slash-separated path/specifier, with per-token segment counts. */
export function tokenHits(pathLike, tokens) {
  const segments = pathLike.split("/").filter(Boolean);
  const hits = new Map();
  for (const token of tokens) {
    let n = 0;
    for (const seg of segments) if (segmentMatchesToken(seg, token)) n += 1;
    if (n > 0) hits.set(token, n);
  }
  return hits;
}

/** Import/require/export-from specifiers in comment-stripped source. Exported for tests. */
export function extractImportSpecifiers(source) {
  const specs = [];
  IMPORT_SPECIFIER_RE.lastIndex = 0;
  let m;
  while ((m = IMPORT_SPECIFIER_RE.exec(source)) !== null) specs.push(m[1]);
  return specs;
}

function listFiles(repoRoot = REPO_ROOT) {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...SCAN_ROOTS],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return out.split("\0").filter(Boolean);
}

/**
 * Scan core for vendor-token occurrences. Returns
 * { [`<file> :: path :: <token>` | `<file> :: import :: <specifier>`]: count }.
 * `files` is injectable for tests (repo-relative, forward-slash).
 */
export function scanVendorTokens(repoRoot = REPO_ROOT, files = listFiles(repoRoot), tokens = vendorWords(repoRoot)) {
  const occ = {};
  for (const rel of files) {
    if (isExemptFile(rel)) continue;
    // `git ls-files --cached` still lists a file DELETED from the worktree but
    // not yet committed — scan the worktree truth so a removal shows up as a
    // stale baseline entry immediately, not only after the commit.
    if (!existsSync(join(repoRoot, rel))) continue;

    // Surface 1+2: filename + directory/route segments.
    for (const [token, count] of tokenHits(rel, tokens)) {
      occ[`${rel} :: path :: ${token}`] = count;
    }

    // Surface 3: import specifiers (code files only).
    if (!CODE_FILE_RE.test(rel)) continue;
    let source;
    try {
      source = readFileSync(join(repoRoot, rel), "utf8");
    } catch {
      continue;
    }
    const specCounts = new Map();
    for (const spec of extractImportSpecifiers(stripComments(source))) {
      if (isSanctionedSpecifier(spec)) continue;
      if (tokenHits(spec, tokens).size === 0) continue;
      specCounts.set(spec, (specCounts.get(spec) ?? 0) + 1);
    }
    for (const [spec, count] of specCounts) {
      occ[`${rel} :: import :: ${spec}`] = count;
    }
  }
  return occ;
}

function sortKeys(o) {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
}

/** Keys whose CURRENT count exceeds the baseline count, or are entirely new. */
export function diffGrown(baseline, current) {
  const grown = [];
  for (const [k, c] of Object.entries(current)) {
    const base = baseline[k] ?? 0;
    if (c > base) grown.push(`${k} (${base} -> ${c})`);
  }
  return grown.sort();
}

/**
 * Growth of `committed` against `base` minus the one admission: a NEW key
 * whose file is byte-identical at the base (`isUnchangedAtBase(file)`) — the
 * words moved, the code did not. A key already in `base` never grows this way.
 */
export function admittedGrowth(base, committed, { isUnchangedAtBase }) {
  const grown = [];
  for (const entry of diffGrown(base, committed)) {
    const key = entry.replace(/ \(\d+ -> \d+\)$/, "");
    if (!Object.prototype.hasOwnProperty.call(base, key) && isUnchangedAtBase(key.split(" :: ")[0])) continue;
    grown.push(entry);
  }
  return grown;
}

/** Baseline keys whose CURRENT count fell below the baseline count (stale floor). */
export function diffShrunk(baseline, current) {
  const shrunk = [];
  for (const [k, c] of Object.entries(baseline)) {
    const cur = current[k] ?? 0;
    if (cur < c) shrunk.push(`${k} (${c} -> ${cur})`);
  }
  return shrunk.sort();
}

// ---------------------------------------------------------------------------
// The SDK's exported names (cinatra#4875) — see THE SDK'S EXPORTED NAMES above.
// ---------------------------------------------------------------------------

export const SDK_NAME_CLASS = "sdk-name-with-extension-word";

/** The SDK packages a pack may import (scripts/extensions/conformance-gate.mjs, rule `imports`). */
export const SDK_PACKAGE_DIRS = Object.freeze(["packages/sdk-extensions", "packages/sdk-ui"]);

const BASELINE_REL = "scripts/audit/vendor-token-core-gate.baseline.json";
/** An SDK entry or export that cannot be read: a scanner error (exit 2), never a pass. */
export class SdkNamesError extends Error {
  constructor(message) {
    super(message);
    this.name = "SdkNamesError";
  }
}

function loadTypeScript() {
  try {
    return createRequire(import.meta.url)("typescript");
  } catch {
    throw new SdkNamesError("the TypeScript compiler is not installed (run pnpm install first)");
  }
}

/**
 * The lower-case words of an exported name: split on `_`, `-` and every other
 * non-alphanumeric, on camelCase, between an acronym run and the next word
 * (`CRMConnector` -> crm, connector) and between letters and digits.
 */
export function nameTokens(name) {
  return String(name)
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([A-Za-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * The border words a name carries: a word matches one token, or a run of
 * consecutive tokens written together (a word with digits, or one written as
 * two words in the name). Whole words only: a word is never found inside a
 * longer token. Sorted.
 */
export function nameWordHits(name, words) {
  const set = words instanceof Set ? words : new Set(words);
  const tokens = nameTokens(name);
  const hits = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    let run = "";
    for (let j = i; j < tokens.length; j += 1) {
      run += tokens[j];
      if (set.has(run)) hits.add(run);
    }
  }
  return [...hits].sort();
}

const DECLARATION_FILE = /\.d\.(ts|mts|cts)$/;
const SOURCE_FILE = /\.tsx?$/;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * A target this rule reads names a file inside the package: it starts with
 * `./`, holds no empty, `.`, `..` or `node_modules` segment, and names an
 * existing regular file whose real path stays inside the package. Returns the
 * absolute path, or null.
 */
function containedTargetFile(pkgAbs, target) {
  if (typeof target !== "string" || !target.startsWith("./")) return null;
  const segments = target.slice(2).split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".." || s === "node_modules")) return null;
  const file = join(pkgAbs, ...segments);
  try {
    if (!statSync(file).isFile()) return null;
    return realpathSync(file).startsWith(`${realpathSync(pkgAbs)}${sep}`) ? file : null;
  } catch {
    return null;
  }
}

/**
 * The entry points of one SDK package: `[{ specifier, file }]`, one per key of
 * its `exports` map. The rule reads exactly the two entry forms the SDK
 * packages use, and no other (see THE SDK'S EXPORTED NAMES above):
 *  (A) a string target to a TypeScript source file (`.ts` or `.tsx`, not a
 *      declaration file): that file is the entry;
 *  (B) a conditions object with exactly the keys `types` and `default`, in
 *      that order, both string targets, `types` a declaration file (`.d.ts`,
 *      `.d.mts`, `.d.cts`): the `types` file is the entry (the names a
 *      TypeScript consumer gets).
 * Every target must name an existing file inside the package. Any other form
 * (a root conditions object, another condition name, a fallback array, a
 * null, a subpath pattern, an extensionless or JavaScript string target, a
 * missing file) throws SdkNamesError "export form not read yet", naming the
 * package and the subpath: a form the rule does not read never passes unread.
 */
export function sdkEntryPoints(repoRoot, pkgDir) {
  const abs = join(repoRoot, pkgDir);
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(abs, "package.json"), "utf8"));
  } catch {
    throw new SdkNamesError(`${pkgDir}/package.json is unreadable`);
  }
  if (typeof pkg?.name !== "string" || !pkg.name) throw new SdkNamesError(`${pkgDir}/package.json names no package`);
  const notRead = (subpath, why) => new SdkNamesError(`export form not read yet: ${pkg.name} "${subpath}": ${why}`);
  const map = pkg.exports;
  if (!isPlainObject(map) || Object.keys(map).length === 0) {
    throw notRead(".", "the exports field is not an object of subpaths");
  }
  const keys = Object.keys(map);
  if (!keys.every((k) => k === "." || k.startsWith("./"))) {
    throw notRead(".", "a conditions object at the root of the exports field");
  }
  const entries = [];
  for (const key of keys) {
    if (key.includes("*") || key.endsWith("/")) throw notRead(key, "a subpath pattern");
    const specifier = key === "." ? pkg.name : `${pkg.name}/${key.slice(2)}`;
    const target = map[key];
    if (typeof target === "string") {
      if (!SOURCE_FILE.test(target) || DECLARATION_FILE.test(target)) {
        throw notRead(key, `a string target that is no TypeScript source file (${target})`);
      }
      const file = containedTargetFile(abs, target);
      if (!file) throw notRead(key, `the target names no file inside the package (${target})`);
      entries.push({ specifier, file });
      continue;
    }
    if (target === null) throw notRead(key, "a null target");
    if (Array.isArray(target)) throw notRead(key, "a fallback array");
    if (!isPlainObject(target)) throw notRead(key, `a target of type ${typeof target}`);
    const conditions = Object.keys(target);
    if (conditions.length !== 2 || conditions[0] !== "types" || conditions[1] !== "default") {
      throw notRead(key, `the conditions ${JSON.stringify(conditions)} (only "types" then "default" are read)`);
    }
    const { types, default: impl } = target;
    if (typeof types !== "string" || typeof impl !== "string") throw notRead(key, "a condition whose target is no string");
    if (!DECLARATION_FILE.test(types)) throw notRead(key, `a "types" target that is no declaration file (${types})`);
    const file = containedTargetFile(abs, types);
    if (!file) throw notRead(key, `the "types" target names no file inside the package (${types})`);
    if (!containedTargetFile(abs, impl)) throw notRead(key, `the "default" target names no file inside the package (${impl})`);
    entries.push({ specifier, file });
  }
  return entries;
}

/**
 * The compiler options of the repository's own root tsconfig.json (module
 * resolution, `baseUrl`, `paths` and the ambient `types` included), so a name resolves as in the
 * product's typecheck. Its `include` files are not read: the program's root
 * files are the SDK entry files only. Throws SdkNamesError when unreadable.
 */
function repoCompilerOptions(ts, repoRoot) {
  const path = join(repoRoot, "tsconfig.json");
  const read = ts.readConfigFile(path, ts.sys.readFile);
  if (read.error) {
    throw new SdkNamesError(`tsconfig.json is unreadable: ${ts.flattenDiagnosticMessageText(read.error.messageText, " ")}`);
  }
  const host = { ...ts.sys, readDirectory: () => [] };
  const parsed = ts.parseJsonConfigFileContent(read.config, host, repoRoot, undefined, path);
  const errors = parsed.errors.filter((d) => d.code !== 18003); // 18003: no input files (include is not read)
  if (errors.length) {
    throw new SdkNamesError(`tsconfig.json is invalid: ${ts.flattenDiagnosticMessageText(errors[0].messageText, " ")}`);
  }
  // Every option that decides which module or name resolves (`paths`,
  // `baseUrl`, module resolution, `allowJs`, `types`, `typeRoots`, ...) is
  // kept as the root sets it. Only options that concern output or speed are
  // set: no emit, no incremental build info, no language-service plugins,
  // and no type check of declaration files (skipLibCheck reports fewer
  // errors; it does not change what a specifier or a name resolves to).
  return {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
    incremental: false,
    composite: false,
    tsBuildInfoFile: undefined,
    plugins: undefined,
  };
}

/** The ambient external modules (`declare module "x" { ... }`) a file that is no module declares. */
function ambientModulesOf(ts, sf) {
  return sf.statements.filter((s) => ts.isModuleDeclaration(s) && ts.isStringLiteral(s.name) && s.body && ts.isModuleBlock(s.body));
}

/** `export { default } from` / `export { X as default } from`: a clause that exports only the name `default`. */
const exportsOnlyDefault = (ts, stmt) =>
  Boolean(stmt.exportClause) &&
  ts.isNamedExports(stmt.exportClause) &&
  stmt.exportClause.elements.length > 0 &&
  stmt.exportClause.elements.every((el) => el.name.text === "default");

/**
 * Visit every top-level export a pack can import from the SDK packages:
 * `visit({ ts, specifier, sym, target })` once per entry specifier and
 * exported symbol, `sym` the export (its `name` is the name a pack imports)
 * and `target` the declaration it resolves to (an alias resolved). The export
 * named `default` and an `export =` are not visited. The program uses the root
 * tsconfig.json's compiler options. Throws SdkNamesError when the tsconfig, an
 * entry, an `export ... from` module or an exported name does not resolve.
 * Shared by stage 1 (the names) and stage 3 (the members).
 */
function walkSdkExports(repoRoot, packages, visit) {
  const ts = loadTypeScript();
  let options;
  for (const pkgDir of packages) {
    options ??= repoCompilerOptions(ts, repoRoot);
    const entries = sdkEntryPoints(repoRoot, pkgDir);
    const program = ts.createProgram(entries.map((e) => e.file), options);
    const checker = program.getTypeChecker();
    const resolveAlias = (sym) => (sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym);
    for (const entry of entries) {
      // Every `export ... from` the entry reaches must resolve: a missing
      // module drops its names from getExportsOfModule without a word.
      const seenFiles = new Set();
      const queue = [program.getSourceFile(entry.file)];
      while (queue.length) {
        const sf = queue.shift();
        if (!sf) throw new SdkNamesError(`${entry.specifier}: an entry file could not be read by the TypeScript program`);
        if (seenFiles.has(sf.fileName)) continue;
        seenFiles.add(sf.fileName);
        // A file that is no module is read through the ambient modules it declares.
        const isModule = Boolean(checker.getSymbolAtLocation(sf));
        const stmts = isModule ? sf.statements : ambientModulesOf(ts, sf).flatMap((m) => m.body.statements);
        for (const stmt of stmts) {
          if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier) continue;
          // A clause that exports only `default` brings no name: not resolved.
          if (exportsOnlyDefault(ts, stmt)) continue;
          const mod = checker.getSymbolAtLocation(stmt.moduleSpecifier);
          const text = stmt.moduleSpecifier.text;
          if (!mod) {
            throw new SdkNamesError(
              `${entry.specifier}: \`export ... from "${text}"\` in ${relative(repoRoot, sf.fileName)} does not resolve`,
            );
          }
          const next = mod.declarations?.find((d) => ts.isSourceFile(d));
          if (next && !next.fileName.includes("/node_modules/")) queue.push(next);
        }
      }
      // The one name matched, recorded and reported is the exported name a
      // pack imports, `sym.name` of the export (a renamed re-export by its new
      // name, a string export name as written), never the name of the
      // declaration it aliases. Only the top-level names of the entry are
      // read: a namespace export by its own name, never its members.
      const readModule = (moduleSym, specifier) => {
        // `export =`: the module's whole value is its default; no name is read.
        if (moduleSym.exports?.has(ts.InternalSymbolName.ExportEquals)) return;
        for (const sym of checker.getExportsOfModule(moduleSym)) {
          // The export named `default`, whatever its form, is not read in this
          // stage (a consumer chooses its import name): skipped, not resolved.
          if (sym.name === ts.InternalSymbolName.Default) continue;
          const target = resolveAlias(sym);
          if (!target?.declarations?.length) {
            throw new SdkNamesError(`${specifier}: the exported name "${sym.name}" does not resolve`);
          }
          visit({ ts, checker, specifier, sym, target });
        }
      };
      const sf = program.getSourceFile(entry.file);
      const moduleSym = sf && checker.getSymbolAtLocation(sf);
      if (moduleSym) {
        readModule(moduleSym, entry.specifier);
        continue;
      }
      // A file with no import or export is no module: what it makes
      // importable are the ambient modules it declares, each read under the
      // module name a pack imports. A file that declares none exports nothing.
      for (const decl of sf ? ambientModulesOf(ts, sf) : []) {
        const ambient = checker.getSymbolAtLocation(decl.name);
        if (!ambient) throw new SdkNamesError(`${entry.specifier}: the ambient module "${decl.name.text}" does not resolve`);
        readModule(ambient, decl.name.text);
      }
    }
  }
}

/**
 * The SDK's top-level exported names that carry a border word:
 * `{ "<entry specifier> :: <name>": [words] }`, keyed by the exported name a
 * pack imports (a namespace export by its own name, its members not read; the
 * export named `default` and an `export =` contribute no name; an ambient
 * module a non-module target declares is keyed by its module name). The program uses the root tsconfig.json's compiler options.
 * Throws SdkNamesError when the tsconfig, an entry, an `export ... from` module or an
 * exported name does not resolve.
 */
export function scanSdkExportNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkExports(repoRoot, packages, ({ specifier, sym }) => {
    const hits = nameWordHits(sym.name, wordSet);
    if (hits.length) found[`${specifier} :: ${sym.name}`] = hits;
  });
  return sortKeys(found);
}

// ---------------------------------------------------------------------------
// The SDK's interface and class member names (cinatra#4875, stage 3) — see
// THE SDK'S INTERFACE AND CLASS MEMBER NAMES above.
// ---------------------------------------------------------------------------

export const SDK_MEMBER_CLASS = "sdk-member-with-extension-word";

/**
 * The names of the members declared in the body of one exported interface or
 * class declaration. Only the member forms the SDK uses are read: in an
 * interface a property signature or a method signature, in a class a property
 * declaration or a constructor (it has no name; a constructor parameter
 * property is not read yet); a member name must be a plain identifier. Any
 * other member form or name form throws SdkNamesError "member form not read
 * yet", naming the entry specifier, the export and the member.
 */
function declaredMemberNames(ts, decl, specifier, exportName) {
  const notRead = (member, why) =>
    new SdkNamesError(`member form not read yet: ${specifier} :: ${exportName} (${member}): ${why}`);
  const names = [];
  for (const member of decl.members) {
    const label = member.name ? member.name.getText() : ts.SyntaxKind[member.kind];
    if (ts.isConstructorDeclaration(member)) {
      if (!ts.isClassDeclaration(decl)) throw notRead(label, `a ${ts.SyntaxKind[member.kind]} in an interface`);
      const prop = member.parameters.find((p) => ts.isParameterPropertyDeclaration(p, member));
      if (prop) throw notRead(prop.name.getText(), "a constructor parameter property");
      continue;
    }
    const readable = ts.isInterfaceDeclaration(decl)
      ? ts.isPropertySignature(member) || ts.isMethodSignature(member)
      : ts.isPropertyDeclaration(member);
    if (!readable) throw notRead(label, `a ${ts.SyntaxKind[member.kind]}`);
    // `accessor x = 1` parses as a PropertyDeclaration; it is an accessor, a form not read.
    if (member.modifiers?.some((m) => m.kind === ts.SyntaxKind.AccessorKeyword)) throw notRead(label, "an auto-accessor");
    if (!ts.isIdentifier(member.name)) throw notRead(label, `a member name of the form ${ts.SyntaxKind[member.name.kind]}`);
    names.push(member.name.text);
  }
  return names;
}

/**
 * The member names of the SDK's exported interfaces and classes that carry a
 * border word: `{ "<entry specifier> :: <export>.<member>": [words] }`, the
 * export by the name a pack imports. For every top-level export stage 1 reads
 * (walkSdkExports), every interface or class declaration of the symbol it
 * resolves to is read (all declarations of a merged interface), except a
 * declaration in a file under node_modules (a third-party type re-exported is
 * no core name). Only the members declared in the body are read
 * (declaredMemberNames); inherited members are not. The member name alone is
 * split and matched (nameWordHits); the export's own name is stage 1's.
 * Throws SdkNamesError on a scanner error of stage 1 or a member form not read.
 */
export function scanSdkMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkExports(repoRoot, packages, ({ ts, specifier, sym, target }) => {
    for (const decl of target.declarations) {
      if (!ts.isInterfaceDeclaration(decl) && !ts.isClassDeclaration(decl)) continue;
      if (decl.getSourceFile().fileName.includes("/node_modules/")) continue;
      for (const member of declaredMemberNames(ts, decl, specifier, sym.name)) {
        const hits = nameWordHits(member, wordSet);
        if (!hits.length) continue;
        const key = `${specifier} :: ${sym.name}.${member}`;
        found[key] = [...new Set([...(found[key] ?? []), ...hits])].sort();
      }
    }
  });
  return sortKeys(found);
}

// ---------------------------------------------------------------------------
// The SDK's type-alias object member names (cinatra#4875, stage 4) — see
// THE SDK'S TYPE-ALIAS OBJECT MEMBER NAMES above.
// ---------------------------------------------------------------------------

export const SDK_TYPE_MEMBER_CLASS = "sdk-type-member-with-extension-word";

/**
 * The names of the members of one object type literal (the type of an exported
 * type alias). Read: a property signature or a method signature whose name is
 * a plain identifier, a string literal (its text), or a computed name whose
 * expression the type checker gives a string literal type (its value: the key
 * a pack writes, e.g. a capability id constant); an index signature has no
 * member name and is skipped (its parameter name is a parameter name, not
 * read); with `skipUniqueSymbolKeys` (stage 6 only) a computed name of a
 * `unique symbol` type (a phantom brand, no text a pack writes) is skipped too.
 * Any other member form (a call or construct signature, a get or set
 * accessor signature) or name form (a numeric literal, a computed name that is
 * no string literal type) throws SdkNamesError "member form not read yet".
 */
function typeLiteralMemberNames(ts, checker, literal, specifier, exportName, { skipUniqueSymbolKeys = false } = {}) {
  const notRead = (member, why) =>
    new SdkNamesError(`member form not read yet: ${specifier} :: ${exportName} (${member}): ${why}`);
  const names = [];
  for (const member of literal.members) {
    if (ts.isIndexSignatureDeclaration(member)) continue;
    const label = member.name ? member.name.getText() : ts.SyntaxKind[member.kind];
    if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) throw notRead(label, `a ${ts.SyntaxKind[member.kind]}`);
    const name = member.name;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
      names.push(name.text);
      continue;
    }
    if (ts.isComputedPropertyName(name)) {
      const type = checker.getTypeAtLocation(name.expression);
      if (type.isStringLiteral()) {
        names.push(type.value);
        continue;
      }
      // Stage 6 only (skipUniqueSymbolKeys): a key of a `unique symbol` type,
      // the phantom brand of `string & { readonly [Brand]: true }`, has no text
      // a pack writes as a member name and is skipped. Stages 4 and 5 keep
      // refusing it.
      if (skipUniqueSymbolKeys && type.flags & ts.TypeFlags.UniqueESSymbol) continue;
      throw notRead(label, "a computed member name whose type is no string literal");
    }
    throw notRead(label, `a member name of the form ${ts.SyntaxKind[name.kind]}`);
  }
  return names;
}

/**
 * The member names of the SDK's exported type aliases whose type is directly
 * an object type literal (`export type X = { a: string; b(): void }`) that
 * carry a border word: `{ "<entry specifier> :: <export>.<member>": [words] }`,
 * the export by the name a pack imports. For every top-level export stage 1
 * reads (walkSdkExports), every type alias declaration of the symbol it
 * resolves to is read when its type node is a TypeLiteral, except a
 * declaration in a file under node_modules. An alias of any other shape (a
 * union, an intersection, a mapped, conditional, function, array or tuple
 * type, a reference with or without type arguments, a parenthesized literal)
 * is skipped, not refused. Of the literal only its own members are read
 * (typeLiteralMemberNames; a form not read is "member form not read yet");
 * object literals nested in a member's type are not read.
 */
export function scanSdkTypeMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkExports(repoRoot, packages, ({ ts, checker, specifier, sym, target }) => {
    for (const decl of target.declarations) {
      if (!ts.isTypeAliasDeclaration(decl) || !ts.isTypeLiteralNode(decl.type)) continue;
      if (decl.getSourceFile().fileName.includes("/node_modules/")) continue;
      for (const member of typeLiteralMemberNames(ts, checker, decl.type, specifier, sym.name)) {
        const hits = nameWordHits(member, wordSet);
        if (!hits.length) continue;
        const key = `${specifier} :: ${sym.name}.${member}`;
        found[key] = [...new Set([...(found[key] ?? []), ...hits])].sort();
      }
    }
  });
  return sortKeys(found);
}

// ---------------------------------------------------------------------------
// The SDK's union-alias object member names (cinatra#4875, stage 5) — see
// THE SDK'S UNION-ALIAS OBJECT MEMBER NAMES above.
// ---------------------------------------------------------------------------

export const SDK_UNION_MEMBER_CLASS = "sdk-union-member-with-extension-word";

/**
 * The member names of the SDK's exported type aliases whose type is directly a
 * union (`export type R = { ok: true; value: X } | { ok: false }`) that carry a
 * border word, read from the union's DIRECT object type literal operands only:
 * `{ "<entry specifier> :: <export>.<member>": [words] }`, the export by the
 * name a pack imports. Same exports as stage 4 (walkSdkExports); a declaration
 * in a file under node_modules is not read. Each literal operand is read by
 * typeLiteralMemberNames unchanged; every other operand (a reference, a
 * keyword, a parenthesized or nested type) is skipped, not refused. An alias
 * that is directly a literal is stage 4's and is not read here.
 */
export function scanSdkUnionMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  return scanSdkAliasOperandMemberNames(repoRoot, words, { packages, isAliasType: (ts, node) => ts.isUnionTypeNode(node) });
}

// ---------------------------------------------------------------------------
// The SDK's intersection-alias object member names (cinatra#4875, stage 6) —
// see THE SDK'S INTERSECTION-ALIAS OBJECT MEMBER NAMES above.
// ---------------------------------------------------------------------------

export const SDK_INTERSECTION_MEMBER_CLASS = "sdk-intersection-member-with-extension-word";

/**
 * The member names of the SDK's exported type aliases whose type is directly
 * an intersection (`export type X = Base & { extra: string }`) that carry a
 * border word, read from the intersection's DIRECT object type literal
 * operands only, in the same form as scanSdkUnionMemberNames. An alias that is
 * directly a literal is stage 4's, one that is directly a union is stage 5's;
 * neither is read here.
 */
export function scanSdkIntersectionMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  return scanSdkAliasOperandMemberNames(repoRoot, words, {
    packages,
    isAliasType: (ts, node) => ts.isIntersectionTypeNode(node),
    skipUniqueSymbolKeys: true,
  });
}

/**
 * Stages 5 and 6 share this reading: of every exported type alias whose type
 * node is directly of the shape `isAliasType` accepts (a union, an
 * intersection), the DIRECT operands that are object type literals, each read
 * by typeLiteralMemberNames unchanged; every other operand is skipped, not
 * refused. A declaration in a file under node_modules is not read.
 * `skipUniqueSymbolKeys` is passed on to typeLiteralMemberNames (stage 6 only).
 */
function scanSdkAliasOperandMemberNames(repoRoot, words, { packages, isAliasType, skipUniqueSymbolKeys = false }) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkExports(repoRoot, packages, ({ ts, checker, specifier, sym, target }) => {
    for (const decl of target.declarations) {
      if (!ts.isTypeAliasDeclaration(decl) || !isAliasType(ts, decl.type)) continue;
      if (decl.getSourceFile().fileName.includes("/node_modules/")) continue;
      for (const operand of decl.type.types) {
        if (!ts.isTypeLiteralNode(operand)) continue;
        for (const member of typeLiteralMemberNames(ts, checker, operand, specifier, sym.name, { skipUniqueSymbolKeys })) {
          const hits = nameWordHits(member, wordSet);
          if (!hits.length) continue;
          const key = `${specifier} :: ${sym.name}.${member}`;
          found[key] = [...new Set([...(found[key] ?? []), ...hits])].sort();
        }
      }
    }
  });
  return sortKeys(found);
}

/**
 * One recorded section (`sdkNames`, `sdkSubpaths`) of a baseline document. A
 * section is never removed: a document without the property throws "the
 * section is removed" (an empty section is written as `{}` and stays), as
 * agent-extension-code-gate.mjs fails a removed class. Throws when malformed.
 */
export function readSectionFloor(doc, section) {
  if (!isPlainObject(doc) || !hasOwn(doc, section)) {
    throw new Error(`the "${section}" section is removed (a section is never removed; an empty one is written as {})`);
  }
  const floor = doc[section];
  if (!isPlainObject(floor)) throw new Error(`"${section}" is not an object`);
  return floor;
}

/** The `sdkNames` section of a baseline document (readSectionFloor). */
export function readSdkNamesFloor(doc) {
  return readSectionFloor(doc, "sdkNames");
}

/**
 * The findings `{ "<key>": [words] }` of one class against its recorded
 * `section` of the committed baseline and against the base. Each entry binds
 * ONE word, keyed `<key> :: <word>`, with a reason. A key that carries a word
 * not recorded for it fails; a recorded word it no longer carries is stale;
 * an entry without a reason fails; the section only shrinks against
 * VENDOR_TOKEN_BASE, is never removed, and is seeded once, when the base list
 * has no such property. `what` is the finding's sentence, `gone` says what a
 * stale entry means; `className` names the class in the finding line
 * (default SDK_NAME_CLASS). Returns `{ ok, lines, found, guardLines }`.
 */
export function checkRecordedSection(repoRoot, { section, found, what, gone, env = process.env, className = SDK_NAME_CLASS }) {
  let floor;
  try {
    floor = readSectionFloor(JSON.parse(readFileSync(join(repoRoot, BASELINE_REL), "utf8")), section);
  } catch (err) {
    return { ok: false, found, lines: [`[vendor-token-core-gate] FAIL — ${BASELINE_REL}: ${err?.message ?? err}.`] };
  }
  const lines = [];
  const foundPairs = new Set(Object.entries(found).flatMap(([k, ws]) => ws.map((w) => `${k} :: ${w}`)));
  const added = Object.keys(found)
    .map((k) => [k, found[k].filter((w) => !hasOwn(floor, `${k} :: ${w}`))])
    .filter(([, ws]) => ws.length);
  if (added.length) {
    lines.push(
      `[vendor-token-core-gate] FAIL — ${added.length} ${className}: ${what}:`,
      ...added.map(([k, ws]) => `  + ${k} (${ws.join(", ")})`),
    );
  }
  const stale = Object.keys(floor).filter((k) => !foundPairs.has(k));
  if (stale.length) {
    lines.push(
      `[vendor-token-core-gate] FAIL — ${stale.length} stale "${section}" entr${stale.length === 1 ? "y" : "ies"} in ${BASELINE_REL} (${gone}; remove the entry):`,
      ...stale.map((k) => `  - ${k}`),
    );
  }
  const unreasoned = Object.keys(floor).filter((k) => !isPermitReason(floor[k]));
  if (unreasoned.length) {
    lines.push(
      `[vendor-token-core-gate] FAIL — "${section}" entr${unreasoned.length === 1 ? "y" : "ies"} without a reason (a sentence of six words or more):`,
      ...unreasoned.map((k) => `  ! ${k}`),
    );
  }
  const guard = compareFloorWithBase({
    gate: "vendor-token-core-gate",
    envVar: "VENDOR_TOKEN_BASE",
    floorPath: BASELINE_REL,
    headFloor: floor,
    repoRoot,
    env,
    parse: (text) => {
      const doc = JSON.parse(text);
      // The one-time seed: only a base list without the section's property.
      // The head must always carry the property (readSectionFloor above), so
      // the seed cannot recur.
      return isPlainObject(doc) && !hasOwn(doc, section) ? null : readSectionFloor(doc, section);
    },
    grown: (base, head) => {
      if (base === null) return [];
      return newKeys(Object.keys(base), Object.keys(head));
    },
  });
  if (!guard.ok) lines.push(...guard.lines);
  return { ok: lines.length === 0, found, lines, guardLines: guard.ok ? guard.lines : [] };
}

const allBorderWords = (repoRoot, words) =>
  words ??
  (() => {
    const loaded = loadBorderWords(repoRoot).words;
    return [...loaded.vendor, ...loaded.domain];
  })();

/**
 * The class `sdk-name-with-extension-word` against the committed record and
 * the base. Returns `{ ok, lines, found }`; `lines` are failures when not ok.
 * Throws SdkNamesError / BorderWordsError on a scanner error.
 */
export function checkSdkNames(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkExportNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  // An entry binds a name to ONE word it was recorded for: the key is
  // `<entry specifier> :: <name> :: <word>`.
  return checkRecordedSection(repoRoot, {
    section: "sdkNames",
    found,
    env,
    what:
      "an SDK export a pack can import is named with a word an extension declares " +
      "(name the contract for what it does, or move it into the extension that owns the word; cinatra#4875)",
    gone: "the name is gone or no longer carries that border word",
  });
}

// ---------------------------------------------------------------------------
// The SDK's subpath names (cinatra#4875, stage 2) — the keys of `exports`.
// ---------------------------------------------------------------------------

/**
 * The subpath names of the SDK packages' `exports` maps that carry a border
 * word: `{ "<package> :: <subpath>": [words] }`. Only the KEYS of the
 * top-level `exports` object are read (the key `"."` has no name and is
 * skipped); targets are not read here (their forms are stage 1's). A key's
 * words: the leading `./` is stripped, the rest is split on `/` into
 * segments, and each segment is split and matched as an exported name is
 * (nameWordHits): a word, or a run of consecutive words written together
 * within a segment. Throws SdkNamesError when a manifest is unreadable, names
 * no package, or its `exports` is not an object.
 */
export function scanSdkSubpathNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  for (const pkgDir of packages) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(repoRoot, pkgDir, "package.json"), "utf8"));
    } catch {
      throw new SdkNamesError(`${pkgDir}/package.json is unreadable`);
    }
    if (typeof pkg?.name !== "string" || !pkg.name) throw new SdkNamesError(`${pkgDir}/package.json names no package`);
    if (!isPlainObject(pkg.exports)) {
      throw new SdkNamesError(`${pkg.name}: the exports field is not an object of subpaths, so its subpath names cannot be read`);
    }
    for (const key of Object.keys(pkg.exports)) {
      if (key === ".") continue;
      const path = key.startsWith("./") ? key.slice(2) : key;
      const hits = new Set(path.split("/").flatMap((segment) => nameWordHits(segment, wordSet)));
      if (hits.size) found[`${pkg.name} :: ${key}`] = [...hits].sort();
    }
  }
  return sortKeys(found);
}

/**
 * Stage 2 of `sdk-name-with-extension-word`: the subpath names against the
 * `sdkSubpaths` section (`<package> :: <subpath> :: <word>`), with the same
 * list logic as `sdkNames` (checkRecordedSection). Throws SdkNamesError /
 * BorderWordsError on a scanner error.
 */
export function checkSdkSubpaths(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkSubpathNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkSubpaths",
    found,
    env,
    what:
      "an SDK subpath a pack can import is named with a word an extension declares " +
      "(name the subpath for what it does, or move the surface into the extension that owns the word; cinatra#4875)",
    gone: "the subpath is gone or no longer carries that border word",
  });
}

/**
 * Stage 3, class `sdk-member-with-extension-word`: the member names of the
 * exported interfaces and classes (scanSdkMemberNames) against the
 * `sdkMembers` section (`<specifier> :: <export>.<member> :: <word>`), with the
 * same list logic as `sdkNames` (checkRecordedSection). Throws SdkNamesError /
 * BorderWordsError on a scanner error.
 */
export function checkSdkMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkMembers",
    className: SDK_MEMBER_CLASS,
    found,
    env,
    what:
      "a member of an SDK interface or class a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the contract into the extension that owns the word; cinatra#4875)",
    gone: "the member is gone or no longer carries that border word",
  });
}

/**
 * Stage 4, class `sdk-type-member-with-extension-word`: the member names of
 * the exported type aliases whose type is an object type literal
 * (scanSdkTypeMemberNames) against the `sdkTypeMembers` section
 * (`<specifier> :: <export>.<member> :: <word>`), with the same list logic as
 * `sdkNames` (checkRecordedSection). Throws SdkNamesError / BorderWordsError
 * on a scanner error.
 */
export function checkSdkTypeMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkTypeMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkTypeMembers",
    className: SDK_TYPE_MEMBER_CLASS,
    found,
    env,
    what:
      "a member of an SDK object type alias a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the type into the extension that owns the word; cinatra#4875)",
    gone: "the member is gone or no longer carries that border word",
  });
}

/**
 * Stage 5, class `sdk-union-member-with-extension-word`: the member names of
 * the direct object literal operands of the exported union type aliases
 * (scanSdkUnionMemberNames) against the `sdkUnionMembers` section
 * (`<specifier> :: <export>.<member> :: <word>`), with the same list logic as
 * `sdkNames` (checkRecordedSection). Throws SdkNamesError / BorderWordsError
 * on a scanner error.
 */
export function checkSdkUnionMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkUnionMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkUnionMembers",
    className: SDK_UNION_MEMBER_CLASS,
    found,
    env,
    what:
      "a member of an object literal in an SDK union type alias a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the type into the extension that owns the word; cinatra#4875)",
    gone: "the member is gone or no longer carries that border word",
  });
}

/**
 * Stage 6, class `sdk-intersection-member-with-extension-word`: the member
 * names of the direct object literal operands of the exported intersection
 * type aliases (scanSdkIntersectionMemberNames) against the
 * `sdkIntersectionMembers` section (`<specifier> :: <export>.<member> ::
 * <word>`), with the same list logic as `sdkNames` (checkRecordedSection).
 * Throws SdkNamesError / BorderWordsError on a scanner error.
 */
export function checkSdkIntersectionMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkIntersectionMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkIntersectionMembers",
    className: SDK_INTERSECTION_MEMBER_CLASS,
    found,
    env,
    what:
      "a member of an object literal in an SDK intersection type alias a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the type into the extension that owns the word; cinatra#4875)",
    gone: "the member is gone or no longer carries that border word",
  });
}

// ---------------------------------------------------------------------------
// The SDK's nested object member names (cinatra#4875, stage 7) — see THE SDK'S
// NESTED OBJECT MEMBER NAMES above.
// ---------------------------------------------------------------------------

export const SDK_NESTED_MEMBER_CLASS = "sdk-nested-member-with-extension-word";

/**
 * The members a stage 3 or stage 4 source declares, each with its name as that
 * stage reads it: `[{ name, member }]`. The name comes from the stage's own
 * reader, unchanged (declaredMemberNames for an interface or class,
 * typeLiteralMemberNames without options for a directly literal alias), so a
 * form either stage refuses is refused here with the same scanner error. Each
 * reader gives exactly one name per member it does not skip (a constructor,
 * an index signature), in source order; the names are paired with those
 * members.
 */
function stageSourceMembers(ts, checker, decl, specifier, exportName) {
  const literal = ts.isTypeAliasDeclaration(decl);
  const names = literal
    ? typeLiteralMemberNames(ts, checker, decl.type, specifier, exportName)
    : declaredMemberNames(ts, decl, specifier, exportName);
  const members = (literal ? decl.type.members : decl.members).filter((m) =>
    literal ? !ts.isIndexSignatureDeclaration(m) : !ts.isConstructorDeclaration(m),
  );
  if (names.length !== members.length) {
    throw new SdkNamesError(`member form not read yet: ${specifier} :: ${exportName}: the members could not be paired with their names`);
  }
  return members.map((member, i) => ({ name: names[i], member }));
}

/**
 * The member names of the object type literals written DIRECTLY as the type of
 * a property that stage 3 (an exported interface or class) or stage 4 (an
 * exported alias that is directly an object type literal) reads, that carry a
 * border word: `{ "<entry specifier> :: <export>.<member>.<inner>": [words] }`.
 * One level only: a property whose type node is a TypeLiteral (its own `?` and
 * `readonly` modifiers do not change the type node). The inner literal is read
 * by typeLiteralMemberNames with stage 4's defaults; its error names the export
 * and the member as `<export>.<member>`. A method signature's return or
 * parameter literal, a literal one step away (an array, a type argument, a
 * parenthesized, union or intersection type) and a literal inside the inner
 * literal are not read. Union and intersection operand literals (stages 5, 6)
 * are no source. A declaration in a file under node_modules is not read.
 */
export function scanSdkNestedMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkExports(repoRoot, packages, ({ ts, checker, specifier, sym, target }) => {
    for (const decl of target.declarations) {
      const source =
        ts.isInterfaceDeclaration(decl) ||
        ts.isClassDeclaration(decl) ||
        (ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type));
      if (!source) continue;
      if (decl.getSourceFile().fileName.includes("/node_modules/")) continue;
      for (const { name, member } of stageSourceMembers(ts, checker, decl, specifier, sym.name)) {
        if (!ts.isPropertySignature(member) && !ts.isPropertyDeclaration(member)) continue;
        if (!member.type || !ts.isTypeLiteralNode(member.type)) continue;
        for (const inner of typeLiteralMemberNames(ts, checker, member.type, specifier, `${sym.name}.${name}`)) {
          const hits = nameWordHits(inner, wordSet);
          if (!hits.length) continue;
          const key = `${specifier} :: ${sym.name}.${name}.${inner}`;
          found[key] = [...new Set([...(found[key] ?? []), ...hits])].sort();
        }
      }
    }
  });
  return sortKeys(found);
}

/**
 * Stage 7, class `sdk-nested-member-with-extension-word`: the inner member
 * names (scanSdkNestedMemberNames) against the `sdkNestedMembers` section
 * (`<specifier> :: <export>.<member>.<inner> :: <word>`), with the same list
 * logic as `sdkNames` (checkRecordedSection). Throws SdkNamesError /
 * BorderWordsError on a scanner error.
 */
export function checkSdkNestedMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkNestedMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkNestedMembers",
    className: SDK_NESTED_MEMBER_CLASS,
    found,
    env,
    what:
      "a member of an object literal written as the type of an SDK member a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the type into the extension that owns the word; cinatra#4875)",
    gone: "the inner member is gone or no longer carries that border word",
  });
}

// ---------------------------------------------------------------------------
// The SDK's array element object member names (cinatra#4875, stage 8) — see
// THE SDK'S ARRAY ELEMENT OBJECT MEMBER NAMES above.
// ---------------------------------------------------------------------------

export const SDK_ARRAY_ELEMENT_MEMBER_CLASS = "sdk-array-element-member-with-extension-word";

/** The two global array type names stage 8 reads as a plain identifier type reference. */
const ARRAY_TYPE_NAMES = new Set(["Array", "ReadonlyArray"]);

/**
 * The object type literal that is the element of a member's type node, or
 * null. Read, and nothing else: an ArrayType whose element type is a
 * TypeLiteral (`{ ... }[]`); the `readonly` type operator directly around such
 * an ArrayType (`readonly { ... }[]`); a type reference whose name is the plain
 * identifier `Array` or `ReadonlyArray` with exactly one type argument that is
 * a TypeLiteral (`Array<{ ... }>`). A qualified name, another generic, a
 * nested array, a tuple, a union or a parenthesized type gives null.
 */
function arrayElementLiteral(ts, typeNode) {
  let node = typeNode;
  if (node && ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isArrayTypeNode(node.type)) {
    node = node.type;
  }
  if (!node) return null;
  if (ts.isArrayTypeNode(node)) return ts.isTypeLiteralNode(node.elementType) ? node.elementType : null;
  if (
    node === typeNode &&
    ts.isTypeReferenceNode(node) &&
    ts.isIdentifier(node.typeName) &&
    ARRAY_TYPE_NAMES.has(node.typeName.text) &&
    node.typeArguments?.length === 1 &&
    ts.isTypeLiteralNode(node.typeArguments[0])
  ) {
    return node.typeArguments[0];
  }
  return null;
}

/**
 * The member names of the object type literal that is the ELEMENT of an array
 * written directly as the type of a property that stage 3 (an exported
 * interface or class) or stage 4 (an exported alias that is directly an object
 * type literal) reads, that carry a border word:
 * `{ "<entry specifier> :: <export>.<member>[].<inner>": [words] }`. The forms
 * read are arrayElementLiteral's (`{ ... }[]`, `readonly { ... }[]`,
 * `Array<{ ... }>`, `ReadonlyArray<{ ... }>`). The outer member is named by its
 * stage's own reader (stageSourceMembers); the element literal is read by
 * typeLiteralMemberNames with stage 4's defaults, its error naming
 * `<export>.<member>[]`. A literal written directly as the member's type is
 * stage 7's and is not read here. A declaration under node_modules is not read.
 */
export function scanSdkArrayElementMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkExports(repoRoot, packages, ({ ts, checker, specifier, sym, target }) => {
    for (const decl of target.declarations) {
      const source =
        ts.isInterfaceDeclaration(decl) ||
        ts.isClassDeclaration(decl) ||
        (ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type));
      if (!source) continue;
      if (decl.getSourceFile().fileName.includes("/node_modules/")) continue;
      for (const { name, member } of stageSourceMembers(ts, checker, decl, specifier, sym.name)) {
        if (!ts.isPropertySignature(member) && !ts.isPropertyDeclaration(member)) continue;
        const element = arrayElementLiteral(ts, member.type);
        if (!element) continue;
        for (const inner of typeLiteralMemberNames(ts, checker, element, specifier, `${sym.name}.${name}[]`)) {
          const hits = nameWordHits(inner, wordSet);
          if (!hits.length) continue;
          const key = `${specifier} :: ${sym.name}.${name}[].${inner}`;
          found[key] = [...new Set([...(found[key] ?? []), ...hits])].sort();
        }
      }
    }
  });
  return sortKeys(found);
}

/**
 * Stage 8, class `sdk-array-element-member-with-extension-word`: the element
 * member names (scanSdkArrayElementMemberNames) against the
 * `sdkArrayElementMembers` section (`<specifier> :: <export>.<member>[].<inner>
 * :: <word>`), with the same list logic as `sdkNames` (checkRecordedSection).
 * Throws SdkNamesError / BorderWordsError on a scanner error.
 */
export function checkSdkArrayElementMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkArrayElementMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkArrayElementMembers",
    className: SDK_ARRAY_ELEMENT_MEMBER_CLASS,
    found,
    env,
    what:
      "a member of an object literal written as the array element type of an SDK member a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the type into the extension that owns the word; cinatra#4875)",
    gone: "the element member is gone or no longer carries that border word",
  });
}

// ---------------------------------------------------------------------------
// The SDK's parameter object member names (cinatra#4875, stage 9) — see THE
// SDK'S PARAMETER OBJECT MEMBER NAMES above.
// ---------------------------------------------------------------------------

export const SDK_PARAMETER_MEMBER_CLASS = "sdk-parameter-member-with-extension-word";

/**
 * The call signature a stage 3 or stage 4 member declares, or null: a method
 * signature (interface, literal) is its own signature; a property signature
 * (interface, literal) or property declaration (class) whose type node is
 * directly a function type `(…) => …` gives that function type. A class
 * method is refused by stage 3 before this is reached; every other member or
 * type gives null.
 */
function memberCallSignature(ts, member) {
  if (ts.isMethodSignature(member)) return member;
  if ((ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) && member.type && ts.isFunctionTypeNode(member.type)) {
    return member.type;
  }
  return null;
}

/**
 * The member names of the object type literals written DIRECTLY as the type of
 * a PARAMETER of a call signature that a stage 3 or stage 4 member declares
 * (memberCallSignature: a method signature, or a property whose type is
 * directly a function type), that carry a border word:
 * `{ "<entry specifier> :: <export>.<member>(#<position>).<inner>": [words] }`,
 * the position 0-based, so the key stays when a parameter is renamed. A
 * parameter whose type node is a TypeLiteral is read, an identifier or a
 * destructuring pattern alike (its own `?` does not change the type node);
 * each declared signature of an overload set is read, a key found in several
 * is one finding. The outer member is named by its stage's own reader
 * (stageSourceMembers); the parameter literal is read by typeLiteralMemberNames
 * with stage 4's defaults, its error naming `<export>.<member>(<parameter>)`
 * (the parameter by its name, a destructuring pattern by `#<position>`).
 * Return types, a parameter whose type only contains a literal (an array, a
 * union, a generic), a literal inside the parameter literal, parameter names
 * and the members of union and intersection operand literals are not read. A
 * declaration under node_modules is not read.
 */
export function scanSdkParameterMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkCallSignatures(repoRoot, packages, ({ ts, checker, specifier, exportName, name, signature }) => {
    signature.parameters.forEach((param, position) => {
      if (!param.type || !ts.isTypeLiteralNode(param.type)) return;
      const label = ts.isIdentifier(param.name) ? param.name.text : `#${position}`;
      for (const inner of typeLiteralMemberNames(ts, checker, param.type, specifier, `${exportName}.${name}(${label})`)) {
        addHits(found, `${specifier} :: ${exportName}.${name}(#${position}).${inner}`, nameWordHits(inner, wordSet));
      }
    });
  });
  return sortKeys(found);
}

/** Adds the words `hits` to the finding `key` of `found` (none: nothing). */
function addHits(found, key, hits) {
  if (hits.length) found[key] = [...new Set([...(found[key] ?? []), ...hits])].sort();
}

/**
 * Every member a stage 3 or stage 4 source declares (an exported interface or
 * class, an exported alias that is directly an object type literal; same
 * entries, same program, same resolution; a declaration under node_modules is
 * not read), named by its stage's own reader (stageSourceMembers):
 * `visit({ ts, checker, specifier, exportName, name, member })`.
 */
function walkSdkSourceMembers(repoRoot, packages, visit) {
  walkSdkExports(repoRoot, packages, ({ ts, checker, specifier, sym, target }) => {
    for (const decl of target.declarations) {
      const source =
        ts.isInterfaceDeclaration(decl) ||
        ts.isClassDeclaration(decl) ||
        (ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type));
      if (!source) continue;
      if (decl.getSourceFile().fileName.includes("/node_modules/")) continue;
      for (const { name, member } of stageSourceMembers(ts, checker, decl, specifier, sym.name)) {
        visit({ ts, checker, specifier, exportName: sym.name, name, member });
      }
    }
  });
}

/**
 * The signature walk stage 9 reads and stage 10 shares: every call signature a
 * stage 3 or stage 4 member declares (memberCallSignature), each declared
 * signature of an overload set: `visit({ ..., name, member, signature })`.
 */
function walkSdkCallSignatures(repoRoot, packages, visit) {
  walkSdkSourceMembers(repoRoot, packages, (ctx) => {
    const signature = memberCallSignature(ctx.ts, ctx.member);
    if (signature) visit({ ...ctx, signature });
  });
}

/**
 * Stage 9, class `sdk-parameter-member-with-extension-word`: the parameter
 * literal member names (scanSdkParameterMemberNames) against the
 * `sdkParameterMembers` section (`<specifier> ::
 * <export>.<member>(#<position>).<inner> :: <word>`), with the same list logic
 * as `sdkNames` (checkRecordedSection). Throws SdkNamesError /
 * BorderWordsError on a scanner error.
 */
export function checkSdkParameterMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  const found = scanSdkParameterMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages });
  return checkRecordedSection(repoRoot, {
    section: "sdkParameterMembers",
    className: SDK_PARAMETER_MEMBER_CLASS,
    found,
    env,
    what:
      "a member of an object literal written as the parameter type of an SDK method a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the contract into the extension that owns the word; cinatra#4875)",
    gone: "the parameter member is gone or no longer carries that border word",
  });
}

// ---------------------------------------------------------------------------
// The last round (cinatra#4875, stage 10): four readings, each its own class
// and section — see THE LAST ROUND above.
// ---------------------------------------------------------------------------

export const SDK_RETURN_MEMBER_CLASS = "sdk-return-member-with-extension-word";
export const SDK_PARAMETER_NESTED_MEMBER_CLASS = "sdk-parameter-nested-member-with-extension-word";
export const SDK_UNION_LITERAL_MEMBER_CLASS = "sdk-union-literal-member-with-extension-word";
export const SDK_PARAMETER_NAME_CLASS = "sdk-parameter-name-with-extension-word";

/** The plain identifier names stage 10's return grammar reads (returnLiterals). */
const PROMISE_TYPE_NAMES = new Set(["Promise"]);
const RECORD_TYPE_NAMES = new Set(["Record"]);

/** A type reference whose name is a plain identifier in `names`, with exactly `arity` type arguments. */
const isPlainGeneric = (ts, node, names, arity) =>
  ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && names.has(node.typeName.text) && node.typeArguments?.length === arity;

/**
 * The object type literal operands of a union whose operands are each an
 * object type literal, `null` or `undefined`, with at least one literal; null
 * for every other node (a union with any other operand included).
 */
function unionLiteralOperands(ts, node) {
  if (!node || !ts.isUnionTypeNode(node)) return null;
  const nullish = (t) =>
    (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword) || t.kind === ts.SyntaxKind.UndefinedKeyword;
  if (!node.types.every((t) => ts.isTypeLiteralNode(t) || nullish(t))) return null;
  const literals = node.types.filter((t) => ts.isTypeLiteralNode(t));
  return literals.length ? literals : null;
}

/**
 * The object type literals a return type node reaches by this grammar and
 * nothing else (reading 1): R := `Promise<B>` | B, with `Promise` a plain
 * identifier and exactly one type argument; B := an object type literal | an
 * array of one (`{ ... }[]`, `Array<{ ... }>`, `ReadonlyArray<{ ... }>`) | a
 * union of object type literals, `null` and `undefined` with at least one
 * literal (unionLiteralOperands) | `Record<K, V>` (a plain identifier, exactly
 * two type arguments) whose V is an object type literal or such a union. Every
 * other node gives no literal.
 */
function returnLiterals(ts, typeNode) {
  if (!typeNode) return [];
  const node = isPlainGeneric(ts, typeNode, PROMISE_TYPE_NAMES, 1) ? typeNode.typeArguments[0] : typeNode;
  const literalOrUnion = (n) => (ts.isTypeLiteralNode(n) ? [n] : unionLiteralOperands(ts, n));
  if (ts.isArrayTypeNode(node)) return ts.isTypeLiteralNode(node.elementType) ? [node.elementType] : [];
  if (isPlainGeneric(ts, node, ARRAY_TYPE_NAMES, 1)) return ts.isTypeLiteralNode(node.typeArguments[0]) ? [node.typeArguments[0]] : [];
  if (isPlainGeneric(ts, node, RECORD_TYPE_NAMES, 2)) return literalOrUnion(node.typeArguments[1]) ?? [];
  return literalOrUnion(node) ?? [];
}

/**
 * The members of one object type literal paired with their names as stage 4's
 * reader gives them (typeLiteralMemberNames with its defaults; a form it
 * refuses is refused with its error): `[{ name, member }]`.
 */
function literalMemberPairs(ts, checker, literal, specifier, exportName) {
  const names = typeLiteralMemberNames(ts, checker, literal, specifier, exportName);
  const members = literal.members.filter((m) => !ts.isIndexSignatureDeclaration(m));
  if (names.length !== members.length) {
    throw new SdkNamesError(`member form not read yet: ${specifier} :: ${exportName}: the members could not be paired with their names`);
  }
  return members.map((member, i) => ({ name: names[i], member }));
}

/**
 * Reading 1: the member names of the object type literals a return type of a
 * stage 9 signature reaches (returnLiterals), that carry a border word:
 * `{ "<entry specifier> :: <export>.<member>().<inner>": [words] }`. Each
 * literal is read by typeLiteralMemberNames with stage 4's defaults, its error
 * naming `<export>.<member>()`. Any other return type is not read, no error.
 */
export function scanSdkReturnMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkCallSignatures(repoRoot, packages, ({ ts, checker, specifier, exportName, name, signature }) => {
    for (const literal of returnLiterals(ts, signature.type)) {
      for (const inner of typeLiteralMemberNames(ts, checker, literal, specifier, `${exportName}.${name}()`)) {
        addHits(found, `${specifier} :: ${exportName}.${name}().${inner}`, nameWordHits(inner, wordSet));
      }
    }
  });
  return sortKeys(found);
}

/**
 * Reading 2: of each parameter literal stage 9 reads, the members whose type
 * node is directly an object type literal (a property signature, its own `?`
 * read), one level: their member names that carry a border word,
 * `{ "<entry specifier> :: <export>.<member>(#<position>).<inner>.<field>": [words] }`.
 * The parameter literal's members are named by stage 4's reader
 * (literalMemberPairs), the nested literal read by it with its defaults, its
 * error naming `<export>.<member>(<parameter>).<inner>`.
 */
export function scanSdkParameterNestedMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkCallSignatures(repoRoot, packages, ({ ts, checker, specifier, exportName, name, signature }) => {
    signature.parameters.forEach((param, position) => {
      if (!param.type || !ts.isTypeLiteralNode(param.type)) return;
      const label = `${exportName}.${name}(${ts.isIdentifier(param.name) ? param.name.text : `#${position}`})`;
      for (const pair of literalMemberPairs(ts, checker, param.type, specifier, label)) {
        if (!ts.isPropertySignature(pair.member) || !pair.member.type || !ts.isTypeLiteralNode(pair.member.type)) continue;
        for (const field of typeLiteralMemberNames(ts, checker, pair.member.type, specifier, `${label}.${pair.name}`)) {
          addHits(found, `${specifier} :: ${exportName}.${name}(#${position}).${pair.name}.${field}`, nameWordHits(field, wordSet));
        }
      }
    });
  });
  return sortKeys(found);
}

/**
 * Reading 3: of each property a stage 3 or stage 4 source declares (a
 * property signature or property declaration), whose type node is directly a
 * union of object type literals, `null` and `undefined` with at least one
 * literal (unionLiteralOperands), the member names of the literal operands
 * that carry a border word: `{ "<entry specifier> :: <export>.<member>.<inner>": [words] }`.
 * A literal written directly as the type is stage 7's and is not read here.
 */
export function scanSdkUnionLiteralMemberNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkSourceMembers(repoRoot, packages, ({ ts, checker, specifier, exportName, name, member }) => {
    if (!ts.isPropertySignature(member) && !ts.isPropertyDeclaration(member)) return;
    for (const literal of unionLiteralOperands(ts, member.type) ?? []) {
      for (const inner of typeLiteralMemberNames(ts, checker, literal, specifier, `${exportName}.${name}`)) {
        addHits(found, `${specifier} :: ${exportName}.${name}.${inner}`, nameWordHits(inner, wordSet));
      }
    }
  });
  return sortKeys(found);
}

/**
 * Reading 4: the NAME of each parameter (a plain identifier) of each stage 9
 * signature that carries a border word:
 * `{ "<entry specifier> :: <export>.<member>(<parameter>)": [words] }`. A
 * destructuring pattern has no name and is not read.
 */
export function scanSdkParameterNames(repoRoot = REPO_ROOT, words = [], { packages = SDK_PACKAGE_DIRS } = {}) {
  const wordSet = new Set(words);
  const found = {};
  walkSdkCallSignatures(repoRoot, packages, ({ ts, specifier, exportName, name, signature }) => {
    for (const param of signature.parameters) {
      if (!ts.isIdentifier(param.name)) continue;
      addHits(found, `${specifier} :: ${exportName}.${name}(${param.name.text})`, nameWordHits(param.name.text, wordSet));
    }
  });
  return sortKeys(found);
}

/**
 * Stage 10 readings 1 to 4 against their own sections, with the same list
 * logic as `sdkNames` (checkRecordedSection). Throws SdkNamesError /
 * BorderWordsError on a scanner error.
 */
export function checkSdkReturnMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  return checkRecordedSection(repoRoot, {
    section: "sdkReturnMembers",
    className: SDK_RETURN_MEMBER_CLASS,
    found: scanSdkReturnMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages }),
    env,
    what:
      "a member of an object literal in the return type of an SDK method a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the contract into the extension that owns the word; cinatra#4875)",
    gone: "the return member is gone or no longer carries that border word",
  });
}

export function checkSdkParameterNestedMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  return checkRecordedSection(repoRoot, {
    section: "sdkParameterNestedMembers",
    className: SDK_PARAMETER_NESTED_MEMBER_CLASS,
    found: scanSdkParameterNestedMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages }),
    env,
    what:
      "a member of an object literal nested in the parameter literal of an SDK method a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the contract into the extension that owns the word; cinatra#4875)",
    gone: "the nested parameter member is gone or no longer carries that border word",
  });
}

export function checkSdkUnionLiteralMembers(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  return checkRecordedSection(repoRoot, {
    section: "sdkUnionLiteralMembers",
    className: SDK_UNION_LITERAL_MEMBER_CLASS,
    found: scanSdkUnionLiteralMemberNames(repoRoot, allBorderWords(repoRoot, words), { packages }),
    env,
    what:
      "a member of an object literal in the union type of an SDK member a pack can import is named with a word an extension declares " +
      "(name the member for what it does, or move the type into the extension that owns the word; cinatra#4875)",
    gone: "the union member is gone or no longer carries that border word",
  });
}

export function checkSdkParameterNames(repoRoot = REPO_ROOT, { words, env = process.env, packages = SDK_PACKAGE_DIRS } = {}) {
  return checkRecordedSection(repoRoot, {
    section: "sdkParameterNames",
    className: SDK_PARAMETER_NAME_CLASS,
    found: scanSdkParameterNames(repoRoot, allBorderWords(repoRoot, words), { packages }),
    env,
    what:
      "a parameter of an SDK method a pack can import is named with a word an extension declares " +
      "(name the parameter for what it holds, or move the contract into the extension that owns the word; cinatra#4875)",
    gone: "the parameter is gone or no longer carries that border word",
  });
}

function writeBaselineFile(occurrences) {
  const total = Object.values(occurrences).reduce((a, b) => a + b, 0);
  // The `sdkNames` and `sdkSubpaths` records (cinatra#4875) carry a reason per
  // entry and are edited by hand; the floor writer keeps them as committed.
  const committed = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, "utf8")) : {};
  writeFileSync(
    BASELINE_PATH,
    JSON.stringify(
      {
        note:
          "Vendor-token core-gate residual floor (cinatra#973 — epic cinatra-ai/cinatra#978: " +
          "core owns integration MECHANISM, never vendor CODE). Each key is a CURRENT tolerated " +
          "vendor-token occurrence in core (src/ + packages/) — a vendor-named file/route " +
          "path segment or a vendor-named import specifier — outside the sanctioned surfaces " +
          "enumerated in scripts/audit/extension-coupling-gates.md. SHRINK-ONLY: regenerate with " +
          "`node scripts/audit/vendor-token-core-gate.mjs --write-baseline` (it refuses growth); " +
          "the floor ratchets down as the epic waves evict each cluster into its owning extension.",
        occurrences: sortKeys(occurrences),
        ...(committed.sdkNamesNote !== undefined ? { sdkNamesNote: committed.sdkNamesNote } : {}),
        ...(committed.sdkNames !== undefined ? { sdkNames: committed.sdkNames } : {}),
        ...(committed.sdkSubpathsNote !== undefined ? { sdkSubpathsNote: committed.sdkSubpathsNote } : {}),
        ...(committed.sdkSubpaths !== undefined ? { sdkSubpaths: committed.sdkSubpaths } : {}),
        ...(committed.sdkMembersNote !== undefined ? { sdkMembersNote: committed.sdkMembersNote } : {}),
        ...(committed.sdkMembers !== undefined ? { sdkMembers: committed.sdkMembers } : {}),
        ...(committed.sdkTypeMembersNote !== undefined ? { sdkTypeMembersNote: committed.sdkTypeMembersNote } : {}),
        ...(committed.sdkTypeMembers !== undefined ? { sdkTypeMembers: committed.sdkTypeMembers } : {}),
        ...(committed.sdkUnionMembersNote !== undefined ? { sdkUnionMembersNote: committed.sdkUnionMembersNote } : {}),
        ...(committed.sdkUnionMembers !== undefined ? { sdkUnionMembers: committed.sdkUnionMembers } : {}),
        ...(committed.sdkIntersectionMembersNote !== undefined ? { sdkIntersectionMembersNote: committed.sdkIntersectionMembersNote } : {}),
        ...(committed.sdkIntersectionMembers !== undefined ? { sdkIntersectionMembers: committed.sdkIntersectionMembers } : {}),
        ...(committed.sdkNestedMembersNote !== undefined ? { sdkNestedMembersNote: committed.sdkNestedMembersNote } : {}),
        ...(committed.sdkNestedMembers !== undefined ? { sdkNestedMembers: committed.sdkNestedMembers } : {}),
        ...(committed.sdkArrayElementMembersNote !== undefined ? { sdkArrayElementMembersNote: committed.sdkArrayElementMembersNote } : {}),
        ...(committed.sdkArrayElementMembers !== undefined ? { sdkArrayElementMembers: committed.sdkArrayElementMembers } : {}),
        ...(committed.sdkParameterMembersNote !== undefined ? { sdkParameterMembersNote: committed.sdkParameterMembersNote } : {}),
        ...(committed.sdkParameterMembers !== undefined ? { sdkParameterMembers: committed.sdkParameterMembers } : {}),
        ...Object.fromEntries(
          ["sdkReturnMembers", "sdkParameterNestedMembers", "sdkUnionLiteralMembers", "sdkParameterNames"]
            .flatMap((s) => [`${s}Note`, s])
            .filter((k) => committed[k] !== undefined)
            .map((k) => [k, committed[k]]),
        ),
      },
      null,
      2,
    ) + "\n",
  );
  return total;
}

function main() {
  const args = process.argv.slice(2);
  const baseRef = process.env.VENDOR_TOKEN_BASE;
  let words;
  try {
    words = loadBorderWords(REPO_ROOT);
  } catch (err) {
    const why = err instanceof BorderWordsError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error: ${why}`);
    process.exit(2);
  }
  if (words.problems.length) {
    console.error(`[vendor-token-core-gate] FAIL — ${words.problems.length} border-word problem(s) (cinatra#4848):`);
    words.problems.forEach((p) => console.error("  ! " + p));
    process.exit(1);
  }
  words.warnings.forEach((w) => console.warn(`[vendor-token-core-gate] warning: ${w}`));
  const current = scanVendorTokens(REPO_ROOT, listFiles(REPO_ROOT), words.words.vendor);
  const totalOcc = Object.values(current).reduce((a, b) => a + b, 0);
  const totalFiles = new Set(Object.keys(current).map((k) => k.split(" :: ")[0])).size;

  if (args.includes("--write-baseline")) {
    // SHRINK-ONLY: refuse to write a baseline that grows any key vs the
    // committed one. Move the vendor-specific code into its owning extension
    // (connector repos materialize under extensions/<scope>/<name> in dev)
    // instead of re-baselining it.
    if (existsSync(BASELINE_PATH)) {
      const committed = JSON.parse(readFileSync(BASELINE_PATH, "utf8")).occurrences ?? {};
      // Byte identity is read at the base reference only: without VENDOR_TOKEN_BASE
      // nothing is admitted (a file committed with a new edge is identical at HEAD).
      const isUnchangedAtBase =
        baseRef && !baseRef.startsWith("-") ? (rel) => fileUnchangedAtRef(REPO_ROOT, baseRef, rel) : () => false;
      const grown = admittedGrowth(committed, current, { isUnchangedAtBase });
      if (grown.length) {
        console.error(
          `[vendor-token-core-gate] FAIL — refusing to write a GROWN baseline (the floor is shrink-only; ` +
            `evict the vendor-specific code into its owning extension instead of re-baselining it — epic cinatra-ai/cinatra#978):`,
        );
        grown.forEach((e) => console.error("  + " + e));
        process.exit(1);
      }
    }
    const total = writeBaselineFile(current);
    console.log(
      `[vendor-token-core-gate] baseline written — ${total} occurrence(s) across ${totalFiles} file(s).`,
    );
    return;
  }

  if (!existsSync(BASELINE_PATH)) {
    console.error("[vendor-token-core-gate] FAIL — no baseline. Run with --write-baseline first.");
    process.exit(1);
  }
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")).occurrences ?? {};

  // Monotonic guard: the committed baseline must be a subset of the base
  // branch's (it may only shrink — no regenerate-to-pass) except the admitted
  // word-born key, and the bridge's vendor list may only shrink. Fails CLOSED
  // on flag-like or unresolvable refs.
  if (baseRef) {
    if (baseRef.startsWith("-")) {
      console.error(`[vendor-token-core-gate] FAIL — VENDOR_TOKEN_BASE="${baseRef}" is flag-like.`);
      process.exit(1);
    }
    let refResolves = false;
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], {
        cwd: REPO_ROOT,
        stdio: ["ignore", "ignore", "ignore"],
      });
      refResolves = true;
    } catch {
      refResolves = false;
    }
    if (!refResolves) {
      console.error(
        `[vendor-token-core-gate] FAIL — VENDOR_TOKEN_BASE="${baseRef}" did not resolve ` +
          `(shallow checkout / misconfig?). Failing closed. Ensure the base ref is fetched (fetch-depth: 0).`,
      );
      process.exit(1);
    }
    let baseText = null;
    try {
      baseText = execFileSync(
        "git",
        ["show", `${baseRef}:scripts/audit/vendor-token-core-gate.baseline.json`],
        { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      baseText = null; // ref resolves but file absent → introducing PR, no constraint
    }
    let baseBridge;
    try {
      baseBridge = bridgeAtRef(REPO_ROOT, baseRef);
    } catch (err) {
      console.error(`[vendor-token-core-gate] FAIL — ${err.message}`);
      process.exit(1);
    }
    const bridgeGrew = baseBridge ? bridgeGrowth(baseBridge, words.bridge).filter((g) => g.startsWith("vendor: ") || g.startsWith("packages: ")) : [];
    if (bridgeGrew.length) {
      console.error(
        `[vendor-token-core-gate] FAIL — the border-word bridge GREW vs ${baseRef} (shrink-only: a pack declares its own words, and a newly pinned pack declares; cinatra#4848):`,
      );
      bridgeGrew.forEach((e) => console.error("  + " + e));
      process.exit(1);
    }
    const bridgeDropped = baseBridge ? bridgeShrinkProblems(baseBridge, words).filter((g) => g.startsWith("vendor: ")) : [];
    if (bridgeDropped.length) {
      console.error(
        `[vendor-token-core-gate] FAIL — word(s) left the border-word bridge vs ${baseRef} without a pinned pack declaring them ` +
          `in the same list (a word leaves the bridge only into a cinatra.borderWords declaration; cinatra#4848):`,
      );
      bridgeDropped.forEach((e) => console.error("  - " + e));
      process.exit(1);
    }
    if (baseText) {
      const grew = admittedGrowth(JSON.parse(baseText).occurrences ?? {}, baseline, {
        isUnchangedAtBase: (rel) => fileUnchangedAtRef(REPO_ROOT, baseRef, rel),
      });
      if (grew.length) {
        console.error(
          `[vendor-token-core-gate] FAIL — committed baseline GREW vs ${baseRef} ` +
            `(shrink-only: the residual floor only ratchets down — no regenerate can raise it):`,
        );
        grew.forEach((e) => console.error("  + " + e));
        process.exit(1);
      }
    }
  }

  const grown = diffGrown(baseline, current);
  if (grown.length) {
    console.error(
      `[vendor-token-core-gate] FAIL — ${grown.length} NEW vendor-token occurrence(s) in core:`,
    );
    grown.forEach((e) => console.error("  + " + e));
    console.error("");
    console.error(
      "Core owns integration MECHANISM, never vendor CODE (epic cinatra-ai/cinatra#978).\n" +
        "Do not add vendor-specific files, route segments, or import edges under src/ or\n" +
        "packages/: move the code into its owning extension (connector repos materialize\n" +
        "as editable workspace source under extensions/<scope>/<name> in dev — same\n" +
        "checkout, same `pnpm dev`), and reach it through the manifest/registry/capability\n" +
        "mechanism (the nango-system model: register at activation, resolve lazily,\n" +
        "fail-loud degradation). A genuinely sanctioned identity surface must be\n" +
        "enumerated in scripts/audit/extension-coupling-gates.md via a reviewed change to\n" +
        "this gate — the committed baseline cannot grow.",
    );
    process.exit(1);
  }

  const stale = diffShrunk(baseline, current);
  if (stale.length) {
    console.error(
      `[vendor-token-core-gate] FAIL — ${stale.length} STALE baseline entr${stale.length === 1 ? "y" : "ies"} ` +
        `(the floor shrank — ratchet it down so the headroom cannot be re-spent):\n` +
        `  node scripts/audit/vendor-token-core-gate.mjs --write-baseline`,
    );
    stale.forEach((e) => console.error("  - " + e));
    process.exit(1);
  }

  // The SDK's exported names, subpath names and interface/class member names
  // (cinatra#4875): both word lists.
  let sdk;
  let subpaths;
  let members;
  const all = [...words.words.vendor, ...words.words.domain];
  try {
    sdk = checkSdkNames(REPO_ROOT, { words: all });
    subpaths = checkSdkSubpaths(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_NAME_CLASS}): ${why}`);
    process.exit(2);
  }
  try {
    members = checkSdkMembers(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_MEMBER_CLASS}): ${why}`);
    process.exit(2);
  }
  let typeMembers;
  try {
    typeMembers = checkSdkTypeMembers(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_TYPE_MEMBER_CLASS}): ${why}`);
    process.exit(2);
  }
  let unionMembers;
  try {
    unionMembers = checkSdkUnionMembers(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_UNION_MEMBER_CLASS}): ${why}`);
    process.exit(2);
  }
  let intersectionMembers;
  try {
    intersectionMembers = checkSdkIntersectionMembers(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_INTERSECTION_MEMBER_CLASS}): ${why}`);
    process.exit(2);
  }
  let nestedMembers;
  try {
    nestedMembers = checkSdkNestedMembers(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_NESTED_MEMBER_CLASS}): ${why}`);
    process.exit(2);
  }
  let arrayElementMembers;
  try {
    arrayElementMembers = checkSdkArrayElementMembers(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_ARRAY_ELEMENT_MEMBER_CLASS}): ${why}`);
    process.exit(2);
  }
  let parameterMembers;
  try {
    parameterMembers = checkSdkParameterMembers(REPO_ROOT, { words: all });
  } catch (err) {
    const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
    console.error(`[vendor-token-core-gate] scanner error (${SDK_PARAMETER_MEMBER_CLASS}): ${why}`);
    process.exit(2);
  }
  // Stage 10, the last round: four readings, each its own class and section.
  const lastRound = [];
  for (const [check, className] of [
    [checkSdkReturnMembers, SDK_RETURN_MEMBER_CLASS],
    [checkSdkParameterNestedMembers, SDK_PARAMETER_NESTED_MEMBER_CLASS],
    [checkSdkUnionLiteralMembers, SDK_UNION_LITERAL_MEMBER_CLASS],
    [checkSdkParameterNames, SDK_PARAMETER_NAME_CLASS],
  ]) {
    try {
      lastRound.push([check(REPO_ROOT, { words: all }), className]);
    } catch (err) {
      const why = err instanceof SdkNamesError ? err.message : err?.stack ?? String(err);
      console.error(`[vendor-token-core-gate] scanner error (${className}): ${why}`);
      process.exit(2);
    }
  }
  const sdkChecks = [
    sdk,
    subpaths,
    members,
    typeMembers,
    unionMembers,
    intersectionMembers,
    nestedMembers,
    arrayElementMembers,
    parameterMembers,
    ...lastRound.map(([c]) => c),
  ];
  if (sdkChecks.some((c) => !c.ok)) {
    sdkChecks.flatMap((c) => c.lines).forEach((l) => console.error(l));
    process.exit(1);
  }
  [...new Set(sdkChecks.flatMap((c) => c.guardLines))].forEach((l) => console.log(l));
  console.log(
    `[vendor-token-core-gate] OK — ${Object.keys(sdk.found).length} recorded ${SDK_NAME_CLASS} name(s), ` +
      `${Object.keys(subpaths.found).length} recorded subpath name(s), ` +
      `${Object.keys(members.found).length} recorded ${SDK_MEMBER_CLASS} name(s), ` +
      `${Object.keys(typeMembers.found).length} recorded ${SDK_TYPE_MEMBER_CLASS} name(s), ` +
      `${Object.keys(unionMembers.found).length} recorded ${SDK_UNION_MEMBER_CLASS} name(s), ` +
      `${Object.keys(intersectionMembers.found).length} recorded ${SDK_INTERSECTION_MEMBER_CLASS} name(s), ` +
      `${Object.keys(nestedMembers.found).length} recorded ${SDK_NESTED_MEMBER_CLASS} name(s), ` +
      `${Object.keys(arrayElementMembers.found).length} recorded ${SDK_ARRAY_ELEMENT_MEMBER_CLASS} name(s), ` +
      `${Object.keys(parameterMembers.found).length} recorded ${SDK_PARAMETER_MEMBER_CLASS} name(s), ` +
      lastRound.map(([c, className]) => `${Object.keys(c.found).length} recorded ${className} name(s)`).join(", ") +
      ` in ${SDK_PACKAGE_DIRS.join(", ")}; 0 new.`,
  );

  console.log(
    `[vendor-token-core-gate] OK — ${totalOcc} tolerated vendor-token occurrence(s) across ${totalFiles} file(s); 0 new; ` +
      `${words.words.vendor.length} vendor word(s) (${words.bridge.vendor.length} from the bridge) over ${words.packCount} pinned pack(s) ` +
      `(shrink-only residual floor — epic cinatra-ai/cinatra#978; sanctioned surfaces enumerated in scripts/audit/extension-coupling-gates.md).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
