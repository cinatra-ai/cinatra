// Everything a test prints: each method of the console, whichever there are, and what is
// written to the two output streams of the process past the console.

import { format, inspect } from "node:util";
import { vi } from "vitest";

export function captureOutput() {
  const printed: string[] = [];
  const methods = (Object.keys(console) as Array<keyof Console>).filter((name) => typeof console[name] === "function" && name !== ("Console" as string));
  const spies = [
    ...methods.map((name) => vi.spyOn(console, name as "log").mockImplementation((...args: unknown[]) => void printed.push(format(...args)))),
    ...[process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
        printed.push(typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : inspect(chunk));
        return true;
      }),
    ),
  ];
  return {
    /** All of it as one text. */
    all: () => printed.join("\n"),
    /** Each call by itself. */
    lines: () => [...printed],
    /** The calls that wrote a line of the extension check. */
    ofTheCheck: () => printed.filter((text) => text.includes("[extension-check]")),
    clear: () => void (printed.length = 0),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}
