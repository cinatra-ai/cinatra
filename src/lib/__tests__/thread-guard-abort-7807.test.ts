// cinatra#7807: the chat guard's stop is read in every language the database speaks.
// red-first-expect: isThreadGuardAbort) is not a function
import { describe, expect, it } from "vitest";

import { resultsOrThrow } from "@/lib/postgres-sync";
import { isThreadGuardAbort } from "@/lib/project-inheritance";

const thrown = (code: string | undefined, message: string): unknown => {
  try {
    resultsOrThrow({ error: { code, message } });
  } catch (error) {
    return error;
  }
};

describe("isThreadGuardAbort", () => {
  it.each([
    'invalid input syntax for type integer: "cinatra-thread-guard:0"',
    "ungültige Eingabesyntax für Typ integer: »cinatra-thread-guard:0«",
    "syntaxe en entrée invalide pour le type integer : « cinatra-thread-guard:0 »",
    'la sintaxis de entrada no es válida para tipo integer: «cinatra-thread-guard:0»',
  ])("knows the guard's own stop: %s", (message) => {
    expect(isThreadGuardAbort(thrown("22P02", message))).toBe(true);
  });

  it.each<[string | undefined, string]>([
    ["23514", 'new row violates check constraint "cinatra-thread-guard:0"'],
    [undefined, 'invalid input syntax for type integer: "cinatra-thread-guard:0"'],
    ["22P02", 'invalid input syntax for type integer: "cinatra-thread-guard:01"'],
    ["22P02", 'invalid input syntax for type integer: "a cinatra-thread-guard:0"'],
    ["22P02", 'invalid input syntax for type uuid: "cinatra-thread-guard:0"'],
    ["22P02", 'invalid input syntax for type integer: "other (cinatra-thread-guard:0)"'],
    ["22P02", 'invalid input syntax for type integer: "other «cinatra-thread-guard:0»"'],
    ["22P02", 'invalid input syntax for type integer: "integer "cinatra-thread-guard:0""'],
  ])("takes nothing else for it: %s %s", (code, message) => {
    expect(isThreadGuardAbort(thrown(code, message))).toBe(false);
  });
});
