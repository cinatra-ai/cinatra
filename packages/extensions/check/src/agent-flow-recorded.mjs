// The recorded list of the check of the agent lifecycle (cinatra#7909),
// scripts/audit/lifecycle-content-gate.recorded.json: its parts, and the one reader of it. Core's check
// over the pinned agents and the one in an agent's own repository read the list with it.

import { isPlainObject } from "./agent-flow.mjs";

const ISSUE_RE = /^cinatra#\d+$/;

export const codeKey = (e) => `${e.file} :: ${e.what}`;
export const flowKey = (e) => `${e.pack} :: ${e.file}`;
/** The parts whose entries carry a count. */
export const SECTIONS = [["code", codeKey], ["flows", flowKey]];
const returnKey = (e) => `${e.pack} :: ${e.file} :: ${e.step}`;
const inputKey = (e) => `${returnKey(e)}, row input ${e.input}`;
const pairKey = (e) => `${e.pack} :: ${e.file} :: ${e.first}, then ${e.second}`;
/**
 * The parts whose entries carry a reason instead of a count. Such an entry may have `"ahead": true`:
 * its step comes with a later pin.
 */
export const REASONED = [["returns", returnKey], ["pairs", pairKey], ["withoutItem", returnKey], ["notSent", inputKey]];

/** What is wrong with the shape of the recorded list (one line each). */
function problemsOf(recorded) {
  if (!isPlainObject(recorded)) return ["the list is not an object"];
  const sections = [...SECTIONS, ...REASONED];
  const out = sections.filter(([s]) => !Array.isArray(recorded[s])).map(([s]) => `${s} is not an array`);
  if (out.length) return out;
  for (const [s, keyOf] of sections) {
    const seen = new Set();
    recorded[s].forEach((e, i) => {
      const names = { code: ["file", "what"], flows: ["pack", "file"], returns: ["pack", "file", "step"], pairs: ["pack", "file", "first", "second"], withoutItem: ["pack", "file", "step"], notSent: ["pack", "file", "step", "input"] }[s];
      if (!isPlainObject(e) || names.some((k) => typeof e[k] !== "string")) return out.push(`${s}[${i}] needs ${names.join(" and ")} (strings)`);
      if (REASONED.some(([r]) => r === s)) {
        if (typeof e.reason !== "string" || !e.reason.trim()) out.push(`${s}[${i}] needs a reason`);
        if (e.ahead !== undefined && e.ahead !== true) out.push(`${s}[${i}] has an "ahead" that is not true`);
      } else if (e.ahead !== undefined) out.push(`${s}[${i}] cannot be ahead`);
      else if (!Number.isInteger(e.count) || e.count < 1) out.push(`${s}[${i}] needs a count of 1 or more`);
      if (typeof e.issue !== "string" || !ISSUE_RE.test(e.issue)) out.push(`${s}[${i}] names no issue (cinatra#<n>)`);
      if (seen.has(keyOf(e))) out.push(`${s}[${i}] records ${keyOf(e)} a second time`);
      seen.add(keyOf(e));
    });
  }
  return out;
}

/** The list of the file with this text, and what is wrong with it (one line each). Only a list without a problem counts. */
export function readRecorded(text) {
  let recorded;
  try {
    recorded = JSON.parse(text);
  } catch (err) {
    return { recorded: null, problems: [`the file is no JSON: ${err.message}`] };
  }
  return { recorded, problems: problemsOf(recorded) };
}
