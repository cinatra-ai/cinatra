import { expect, it } from "vitest";
import { holdsMembershipRoleSql } from "../membership-role-sql";

it("trims exactly the characters that trim() takes off", () => {
  let expected = "";
  for (let code = 0; code <= 0xffff; code++) {
    const character = String.fromCharCode(code);
    if (character.trim() === "") expected += `\\u${code.toString(16).padStart(4, "0")}`;
  }
  expect(holdsMembershipRoleSql("role")).toContain(`btrim(word, E'${expected}')`);
});
