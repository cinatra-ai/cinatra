#!/usr/bin/env node
// Vendor-token core gate: the entry the CI step "Vendor-token core gate"
// (.github/workflows/build-image.yml, job perpetual-core) and the closeout
// suite (scripts/ci/closeout-suite.mjs) call.
//
// Its word checks are removed (cinatra#5060, epic cinatra#5056): the vendor
// words in core file paths and import specifiers, and the `sdk*` sections that
// matched the SDK's exported names, subpaths and members against the border
// words. An extension may have any name, so a list of words cannot be the
// border. Their baseline is removed with them.
//
// What those word lists found that is real vendor or domain code in core now
// stands by path in scripts/audit/known-domain-modules.json. This entry runs
// that list's check (scripts/audit/known-domain-modules-gate.mjs): a listed
// path above its ceiling, or a listed path that is gone, fails. It reads no
// word. VENDOR_TOKEN_BASE, which the CI step sets, is the base the list is
// compared with: no ceiling rises, no path is added, and an entry is removed
// only when its path is gone (unset on a pull request, the pull request's base
// branch is used; see the check's header).
//
// Usage:
//   node scripts/audit/vendor-token-core-gate.mjs
// Exit 0 = clean, 1 = findings.

import { pathToFileURL } from "node:url";
import { main } from "./known-domain-modules-gate.mjs";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
