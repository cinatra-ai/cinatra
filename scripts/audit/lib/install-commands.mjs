// Read the small shell grammar used by the install check. Never execute a command.
export const lifecycleCommands = ["preinstall", "install", "postinstall", "prepare"];

function parts(line) {
  const result = [];
  let words = [];
  let word = null;
  let quote = null;
  function endWord() {
    if (word !== null) words.push(word);
    word = null;
  }
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (";&|".includes(ch)) {
      endWord();
      if (words.length) result.push(words);
      words = [];
    } else if (/\s/.test(ch)) endWord();
    else word = (word ?? "") + ch;
  }
  endWord();
  if (words.length) result.push(words);
  return result;
}

const takesValue = new Set(["--import", "--require", "-r", "--loader", "--env-file"]);
function runtimeFile(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^(?:-e|--eval|-p|--print)(?:=|$)/.test(arg)) return null;
    if (!arg.startsWith("-")) return arg;
    if (takesValue.has(arg)) i++;
  }
  return null;
}

/** Direct downloads and runtime file arguments reachable from one lifecycle command. */
export function installTargets(scripts, command) {
  const targets = [];
  const seen = new Set();
  function follow(key) {
    if (!key || seen.has(key) || !Object.hasOwn(scripts, key) || typeof scripts[key] !== "string") return;
    seen.add(key);
    for (const words of parts(scripts[key])) {
      const assignment = /^[A-Za-z_][A-Za-z_0-9]*=/;
      while (assignment.test(words[0])) words.shift();
      if (words[0] === "cross-env") {
        words.shift();
        while (assignment.test(words[0])) words.shift();
      }
      const [program, ...args] = words;
      if (program === "node" || program === "tsx") {
        const file = runtimeFile(args);
        if (file) targets.push({ file });
        continue;
      }
      const [sub, next] = args.filter(arg => !arg.startsWith("-"));
      if (program === "curl" || program === "wget") targets.push({ name: program });
      else if (program === "git" && ["clone", "fetch", "pull"].includes(sub)) targets.push({ name: "git " + sub });
      else if (program === "pnpm" || program === "yarn") {
        if (sub === "dlx") targets.push({ name: program + " dlx" });
        else follow(sub === "run" ? next : sub);
      } else if (program === "npm" && sub === "run") follow(next);
    }
  }
  follow(command);
  return targets;
}
