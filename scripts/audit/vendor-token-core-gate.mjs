#!/usr/bin/env node
// Vendor-token core gate: the entry the CI step "Vendor-token core gate"
// (.github/workflows/build-image.yml, job perpetual-core-gates) and the closeout
// suite (scripts/ci/closeout-suite.mjs) call.
//
// Every rule of this gate read words: the vendor words in core file paths and
// import specifiers, and the `sdk*` sections that matched the SDK's exported
// names, subpaths and members against the border words. They are retired
// (cinatra#5060, epic cinatra#5056): an extension may have any name, so a list
// of words cannot be the border. Their baseline is removed with them.
//
// Nothing remains to check. The entry stays only because the CI step still
// calls it; it prints one line and exits 0. It ignores its arguments and the
// VENDOR_TOKEN_BASE variable the step sets. A later workflow change removes the
// step, and then this file.

console.log("[vendor-token-core-gate] retired: its word rules are removed (cinatra#5060); nothing to check.");
process.exit(0);
