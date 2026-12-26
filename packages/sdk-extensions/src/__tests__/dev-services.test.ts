import { describe, expect, it } from "vitest";

import { parseDevServices } from "../dev-services";

// cinatra#5374: `cinatra.devServices` is one package-relative compose path.

const PKG = "@acme/example-connector";

describe("parseDevServices", () => {
  it("reads an absent field as no declaration", () => {
    expect(parseDevServices(undefined, PKG)).toBeNull();
  });

  it.each(["./dev-services/compose.yml", "dev-services/compose.yaml", "compose.yml"])(
    "returns the declared path %s",
    (value) => {
      expect(parseDevServices(value, PKG)).toBe(value);
    },
  );

  it.each([
    ["null", null, /must be a string/],
    ["a list", ["./dev-services/compose.yml"], /must be a string/],
    ["an object with its own keys", { compose: "./compose.yml", wait: true }, /must be a string/],
    ["true", true, /must be a string/],
    ["an empty string", "  ", /must not be empty/],
    ["surrounding spaces", " ./compose.yml", /surrounding spaces/],
    ["a line break", "./dev\nservices/compose.yml", /control characters/],
    ["an absolute path", "/etc/compose.yml", /absolute path/],
    ["a drive path", "C:/compose.yml", /absolute path/],
    ["a URL", "https://example.test/compose.yml", /URL/],
    ["a backslash", "dev-services\\compose.yml", /forward slashes/],
    ["a parent segment", "../compose.yml", /stay inside the package/],
    ["a nested parent segment", "./dev-services/../../compose.yml", /stay inside the package/],
    ["an empty segment", "./dev-services//compose.yml", /path segment/],
    ["a folder", "./dev-services", /compose file/],
    ["another file kind", "./dev-services/start.sh", /compose file/],
  ])("refuses %s", (_label, value, reason) => {
    expect(() => parseDevServices(value, PKG)).toThrow(reason);
    expect(() => parseDevServices(value, PKG)).toThrow(PKG);
  });
});
