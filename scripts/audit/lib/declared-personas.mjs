import { readPinnedJson } from "./assert-extensions-cloned.mjs";

const CONFIG = "cinatra/config.json";

export function declaredPersonaLines(dir, sha, files, rel) {
  const file = files.find((f) => f.rel === CONFIG);
  if (!file) return [];
  const label = `${rel}/${CONFIG}`;
  const assistant = readPinnedJson(dir, sha, file, label)?.assistant;
  if (assistant === undefined) return [];
  if (!assistant || typeof assistant !== "object" || Array.isArray(assistant)) {
    throw new Error(`${label}: assistant must be an object`);
  }
  if (typeof assistant.persona !== "string" || !assistant.persona.length) {
    throw new Error(`${label}: assistant.persona needs a non-empty string`);
  }
  return assistant.persona.split(/\r\n?|\n|\u2028|\u2029/)
    .map((line) => line.trim())
    .filter((line) => [...line].length >= 40);
}

export function personaMatcher(personas, entries) {
  const lines = new Set(personas.keys());
  for (const entry of entries) {
    if (entry.kind === "persona") lines.add(entry.value);
  }
  return function* matches(value) {
    for (const line of lines) {
      if (value.includes(line)) yield line;
    }
  };
}
