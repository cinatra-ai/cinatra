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
// the check itself, also of the search for tokens and keys, is "could-not-run". Its reason is for a log only and may
// quote a file or a name: it is not stored with a submission and not shown.
//
// The reason is for a log, not for a person: a fixed sentence, then the message of
// the failure when it holds more than blanks, cut to 500 characters. It can name a
// path of the host.
//
// The run is a worker thread. Its time starts after the input is read and its
// bytes are copied, right before the thread is constructed: the construction and
// the start of the thread are inside it, the reading and that copy outside. The
// construction also copies the paths of a list, or files that are no list, and
// this thread cannot interrupt it: where it uses up the time, the thread is ended
// as soon as it is constructed. Else it is told to end when the time is up,
// whatever it is doing, and the answer does not wait for its end. The timer is set
// in whole milliseconds, rounded up, and asks the clock when it fires. The worker
// copies the answer while the time runs. From the limit on, what the worker or
// its construction brings is "stopped", also an answer the worker sent in time.
// The time is read when this thread takes the answer, not after its clean-up. An
// input refused before the time starts is "could-not-run", however long the
// reading took.
// The bytes of the tarball and of each file are copied at the call, also those on
// shared memory, and only those of the view: of a tarball at most one byte more
// than the reader takes. The reading of a list ends at the first entry the run
// refuses.
//
// The heap of the worker is limited to 512 MB with Node's `resourceLimits`. Bytes
// of buffers do not count in it; for those the limits of the tarball reader are
// the guard (for a list, the caller's: FILE_LIST_LIMITS). One single very large
// allocation can pass the limit, and `--max-old-space-size` given to the process,
// in NODE_OPTIONS or on the command line, replaces it.

import { superviseRun } from "./run-supervisor.mjs";
import { HEAP_LIMIT_MB, RUN_TIME_LIMIT_MS } from "./supervise.mjs";

export { RUN_TIME_LIMIT_MS };

export const runExtensionCheck = (input) => superviseRun(input, { timeoutMs: RUN_TIME_LIMIT_MS, heapMb: HEAP_LIMIT_MB });
