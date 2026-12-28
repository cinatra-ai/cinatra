// cinatra#7965: what waits follows one rule for every assistant. No file of it names an
// assistant or its package, or asks whether one is built in: how an assistant answers is
// read from the list of the assistants.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../..");
const files = (["app/api/assistants/threads", "lib"] as const)
  .flatMap((folder) => readdirSync(path.join(SRC, folder), { recursive: true, encoding: "utf8" }).map((file) => `${folder}/${file}`))
  .filter((file) => /\.ts$/.test(file) && !file.includes("__tests__"))
  .filter((file) => /\/waiting\/|\/(assistant-|watch-)?(waiting|sent)-(messages|cards|store|http)\.ts$|\/few-reads\.ts$/.test(file))
  .sort();

/** The lines of the code, without the comments, in which `text` names somebody. */
const names = (text: string) =>
  text.replaceAll(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "").split("\n")
    .filter((line) => /isBuiltin|-assistant\b|\bhandle\s*[!=]==?\s*["'`]|["'`]@?cinatra["'`]/i.test(line));

describe("the files of the messages that wait", () => {
  it("are found", () => {
    expect(files).toEqual([
      "app/api/assistants/threads/[threadId]/waiting/[messageId]/route.ts",
      "app/api/assistants/threads/[threadId]/waiting/[messageId]/send/route.ts",
      "app/api/assistants/threads/[threadId]/waiting/route.ts",
      "lib/assistant-runtime/few-reads.ts",
      "lib/assistant-runtime/waiting-cards.ts",
      "lib/assistant-runtime/waiting-messages.ts",
      "lib/assistant-runtime/watch-waiting-messages.ts",
      "lib/assistant-sent-messages.ts",
      "lib/assistant-waiting-http.ts",
      "lib/assistant-waiting-store.ts",
      "lib/boot/phases/waiting-messages.ts",
    ]);
  });

  it("name no assistant and no package of one", () => {
    expect(files.flatMap((file) => names(readFileSync(path.join(SRC, file), "utf8")).map((line) => `${file}: ${line.trim()}`))).toEqual([]);
    // The rule itself sees each form.
    for (const line of ['if (a.isBuiltin) x();', 'import "@example/helper-assistant";', 'if (one.handle === "helper") y();', 'const own = "cinatra";']) {
      expect(names(line), line).toHaveLength(1);
    }
  });
});
