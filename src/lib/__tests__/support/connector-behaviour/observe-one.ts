// Runs one recorded connector as the extensions folder holds it now, and writes what it did to a file.
// scripts/extensions/connector-behaviour-against-base.mjs starts it, once for the base and once for the head.
import { readFileSync, writeFileSync } from "node:fs"
import { checkInputs } from "./bundle"
import { answers } from "./outside-answers"
import { harness } from "./run"

const [name, out] = process.argv.slice(2)
const read = (file: string) => JSON.parse(readFileSync("scripts/audit/connector-behaviour." + file + ".json", "utf8"))

async function main() {
  const { "connection service": service, connectors } = read("connectors")
  const recorded = read("recorded")
  const run = harness(service, recorded["not compared"], recorded["random ids"], answers)
  try {
    checkInputs(await run.setup({ [name]: connectors[name] }), [name], service)
    return { observed: await run.observe(name, connectors[name]) }
  } finally {
    await run.close()
  }
}

main().catch(error => ({ error: String(error) })).then(result => writeFileSync(out, JSON.stringify(result)))
