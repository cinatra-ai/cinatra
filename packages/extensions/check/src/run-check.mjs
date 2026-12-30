// One run of the extension check, with its run states (cinatra#7011).
//
// `runExtensionCheck({ bytes })` checks a package tarball and
// `runExtensionCheck({ files })` a list of `{ path, bytes }`. The rules of the check
// and those for a submitted package run. The answer is one of:
//   { state: "checked", findings: [{ rule, severity, file, line, message, fix }] }
//   { state: "could-not-run", reason }
//   { state: "stopped-after-20-seconds", reason }
// The last two hold no `findings` key, so neither reads as a package without one.
// The findings are in the form and order of `formatFindings` (result.mjs). A fault
// of the package (also a refused tarball, a code file that does not parse or one
// nested too deeply) is "checked" with one error. Where a file cannot be read,
// only the findings about the limits of the file list stay beside it. A failure of
// the check itself, also of the search for tokens, is "could-not-run". Its reason is for a log only and may
// quote a file or a name: it is not stored with a submission and not shown.
//
// The reason is for a log, not for a person: a fixed sentence, then the message of
// the failure when it holds more than blanks, cut to 500 characters. It can name a
// path of the host.
//
// The run is a worker thread, ended when the time is up, whatever it is doing. The
// start of the worker is inside that time. Outside it: the copy of the input into
// the worker, which this thread makes. The worker copies the answer while the time
// runs. An answer that this thread has not taken when the time is up is "stopped",
// also one the worker sent in time.
// The bytes of the tarball and of each file are copied at the call, also those on
// shared memory, and only those of the view: of a tarball at most one byte more
// than the reader takes.
//
// The heap of the worker is limited to 512 MB with Node's `resourceLimits`. Bytes
// of buffers do not count in it; for those the limits of the tarball reader are
// the guard (for a list, the caller's: FILE_LIST_LIMITS). One single very large
// allocation can pass the limit, and `--max-old-space-size` given to the process,
// in NODE_OPTIONS or on the command line, replaces it.

import { superviseRun } from "./run-supervisor.mjs";

export const RUN_TIME_LIMIT_MS = 20_000;
const HEAP_LIMIT_MB = 512;

export const runExtensionCheck = (input) => superviseRun(input, { timeoutMs: RUN_TIME_LIMIT_MS, heapMb: HEAP_LIMIT_MB });
