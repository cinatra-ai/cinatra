// cinatra#5122: the connectors page offers a provider choice for the
// capabilities in CHOSEN_PROVIDER_CAPABILITIES. Every capability core's chooser
// serves must be in that list, or an admin could not set its provider.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as ids from "@cinatra-ai/sdk-extensions/internal";

const LIB = path.resolve(__dirname, "..");

describe("CHOSEN_PROVIDER_CAPABILITIES", () => {
  it("holds every capability core resolves through chooseCapabilityProvider", () => {
    const names = readdirSync(LIB)
      .filter((file) => file.endsWith(".ts"))
      .flatMap((file) => [
        ...readFileSync(path.join(LIB, file), "utf8").matchAll(
          /return chooseCapabilityProvider\(\s*(\w+)/g,
        ),
      ])
      .map((match) => match[1]!);
    expect(names.length).toBeGreaterThan(0);
    const listed = ids.CHOSEN_PROVIDER_CAPABILITIES.map((entry) => entry.capability);
    const served = names.map((name) => (ids as unknown as Record<string, string>)[name]);
    expect(listed).toEqual(expect.arrayContaining(served));
    expect(new Set(listed).size).toBe(listed.length);
  });
});
