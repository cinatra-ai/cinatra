// cinatra#5346: the payload of `ctx.jobs.enqueue` is typed as the object the
// host requires. The host refuses anything that is not a plain JSON object and
// takes an absent payload as an empty object (src/lib/extension-host-context.ts,
// `extensionJobPayload`); the type states the object part, and the rest stays a
// run-time check.
//
// The compile test reads the type with the TypeScript compiler, so it proves
// itself when the suite runs: a made-up probe calls `enqueue` with each form,
// and the test asserts which lines the compiler refuses. The static block at
// the end states the same with `@ts-expect-error`, which the root typecheck
// enforces. Every type here is made up.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import type { HostJobsPort } from "../host-context";

const HOST_CONTEXT = join(dirname(fileURLToPath(import.meta.url)), "..", "host-context.ts");
const PROBE = join(dirname(fileURLToPath(import.meta.url)), "__jobs_enqueue_probe__.ts");

// Each probe line is one call; `refused` says whether the compiler must refuse it.
const CALLS: ReadonlyArray<{ name: string; code: string; refused: boolean }> = [
  { name: "an object literal", code: `jobs.enqueue("brief-refresh", { topic: "t", note: null });`, refused: false },
  { name: "an interface value", code: `jobs.enqueue("brief-refresh", brief);`, refused: false },
  { name: "an interface value with its optional field left out", code: `jobs.enqueue("brief-refresh", { topic: "t" } as Brief);`, refused: false },
  { name: "a Record<string, unknown> passed through", code: `passThrough("brief-refresh", record, { attempts: 5 });`, refused: false },
  { name: "no payload", code: `jobs.enqueue("brief-refresh");`, refused: false },
  { name: "an explicit undefined", code: `jobs.enqueue("brief-refresh", undefined);`, refused: false },
  { name: "a string", code: `jobs.enqueue("brief-refresh", "text");`, refused: true },
  { name: "a number", code: `jobs.enqueue("brief-refresh", 42);`, refused: true },
  { name: "a boolean", code: `jobs.enqueue("brief-refresh", true);`, refused: true },
  { name: "null", code: `jobs.enqueue("brief-refresh", null);`, refused: true },
];

const HEADER = [
  `import type { HostJobsPort } from ${JSON.stringify(HOST_CONTEXT.replace(/\.ts$/, ""))};`,
  `declare const jobs: HostJobsPort;`,
  `interface Brief { topic: string; note?: string | null }`,
  `declare const brief: Brief;`,
  `declare const record: Record<string, unknown>;`,
  `const passThrough = (jobName: string, payload: Record<string, unknown>, opts?: Record<string, unknown>) => jobs.enqueue(jobName, payload, opts);`,
];

/** The probe's call lines the compiler refuses, by name. */
function refusedCalls(): string[] {
  const source = [...HEADER, ...CALLS.map((c) => c.code)].join("\n");
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (f) => f === PROBE || fileExists(f);
  host.readFile = (f) => (f === PROBE ? source : readFile(f));
  host.getSourceFile = (f, lang, ...rest) => (f === PROBE ? ts.createSourceFile(f, source, lang) : getSourceFile(f, lang, ...rest));
  const program = ts.createProgram({ rootNames: [PROBE], options, host });
  const probe = program.getSourceFile(PROBE);
  if (!probe) throw new Error("the probe did not load");
  const lines = new Set(
    program.getSemanticDiagnostics(probe).map((d) => probe.getLineAndCharacterOfPosition(d.start ?? 0).line - HEADER.length),
  );
  const headerErrors = [...lines].filter((l) => l < 0);
  if (headerErrors.length) throw new Error(`the probe's header does not compile: ${ts.formatDiagnostics(program.getSemanticDiagnostics(probe), host)}`);
  return CALLS.filter((_, i) => lines.has(i)).map((c) => c.name);
}

describe("jobs.enqueue payload type (cinatra#5346)", () => {
  it("the compiler refuses a primitive or null payload and accepts every object form and an absent payload", () => {
    // red-first-expect: jobs.enqueue refuses exactly a primitive or null payload
    expect(refusedCalls(), "jobs.enqueue refuses exactly a primitive or null payload").toEqual(CALLS.filter((c) => c.refused).map((c) => c.name));
  }, 60_000);
});

// The same, stated statically: the root typecheck fails if a line marked
// `@ts-expect-error` compiles, or if an accepted form stops compiling. Never called.
interface StaticBrief {
  topic: string;
  note?: string | null;
}
export function staticPayloadForms(jobs: HostJobsPort, brief: StaticBrief, record: Record<string, unknown>): void {
  void jobs.enqueue("brief-refresh", { topic: "t", note: null });
  void jobs.enqueue("brief-refresh", brief);
  void jobs.enqueue("brief-refresh", record);
  void jobs.enqueue("brief-refresh");
  // @ts-expect-error a string is no object
  void jobs.enqueue("brief-refresh", "text");
  // @ts-expect-error a number is no object
  void jobs.enqueue("brief-refresh", 42);
  // @ts-expect-error null is no object
  void jobs.enqueue("brief-refresh", null);
}
