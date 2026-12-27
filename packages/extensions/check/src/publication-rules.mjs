import { INTERNAL_HOSTNAME_PATTERNS, PRIVATE_ORG_REPO_SLUGS, SOURCE_EXTENSIONS } from "./conformance-rules.mjs";

// ---------------------------------------------------------------------------
// 4. Packaging — the published tarball contains exactly the intended files.
// ---------------------------------------------------------------------------

// The suffix can cross slashes, but a dot in the old pattern could
// never consume a line terminator. Only the last eligible prefix matters.
export function isEnvFile(path) {
  if (path.endsWith(".env")) return true;
  // Reserve at least one character for the suffix.
  const prefix = path.slice(0, -1);
  const start = prefix.lastIndexOf("/.env.") + 1;
  if (!start && !prefix.startsWith(".env.")) return false;
  return !/[\r\n\u2028\u2029]/.test(path.slice(start + 5));
}

function isTestFile(path) {
  return SOURCE_EXTENSIONS.some((ext) => path.endsWith(`.test${ext}`) || path.endsWith(`.spec${ext}`));
}

const FORBIDDEN_PACK_PATTERNS = [
  { re: { test: isEnvFile }, label: "an env file" },
  { re: /(^|\/)\.git(\/|$)/, label: "a .git path" },
  { re: /(^|\/)node_modules(\/|$)/, label: "a vendored node_modules path" },
  { re: /(^|\/)coverage(\/|$)/, label: "a coverage report" },
  { re: { test: isTestFile }, label: "a test file" },
  { re: /(^|\/)__tests__(\/|$)/, label: "a __tests__ directory" },
  { re: /(^|\/)\.DS_Store$/, label: "a .DS_Store artifact" },
  { re: /\.log$/, label: "a log file" },
  { re: /(^|\/)\.planning(\/|$)/, label: "a .planning working file" },
];

export function checkPacklist(pkg, { files, error }, hasNpmIgnore) {
  const findings = [];
  // Shared, memoized (`resolvePacklist`) — the SAME list `checkDeclaredLogo`
  // proves the declared logo against, so the two can never disagree about what
  // ships. This is the sole reporter of a dry-run failure.
  if (files === null) {
    findings.push({
      rule: "packlist.pack-dry-run-failed",
      file: "package.json",
      detail: `\`npm pack --dry-run\` failed: ${error}`,
    });
    return findings;
  }
  for (const path of files) {
    for (const { re, label } of FORBIDDEN_PACK_PATTERNS) {
      if (re.test(path)) {
        findings.push({
          rule: "packlist.forbidden-file",
          file: path,
          detail: `published tarball contains ${label} ("${path}") — repo-internal files must never leak into the published package.`,
        });
      }
    }
  }
  if (!pkg.files && !hasNpmIgnore()) {
    findings.push({
      rule: "packlist.no-files-allowlist",
      file: "package.json",
      severity: "advisory",
      detail: 'no package.json "files" allowlist and no .npmignore — npm falls back to its default ignore rules, which is how a regression class (repo-internal files leaking into the package) has happened before. Declare "files" explicitly.',
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 5. Hygiene for public repos — no private-repo / internal-hostname refs.
// ---------------------------------------------------------------------------

// Read each adjacent pair of path parts as an owner and repository name.
function privateRepoReferences(text) {
  function trimTrailingMarks(part) {
    let end = part.length;
    while (part[end - 1] === "_" || part[end - 1] === ".") end--;
    return part.slice(0, end);
  }

  const found = new Set();
  for (const [run] of text.matchAll(/[A-Za-z0-9._/-]+/g)) {
    const parts = run.split("/");
    for (let i = 1; i < parts.length; i++) {
      const owner = trimTrailingMarks(parts[i - 1].replace(/^[_.-]+/, ""));
      let name = trimTrailingMarks(parts[i].replace(/^_+/, ""));
      if (name.endsWith(".git")) name = trimTrailingMarks(name.slice(0, -4));
      const slug = `${owner}/${name}`;
      if (PRIVATE_ORG_REPO_SLUGS.includes(slug)) found.add(slug);
    }
  }
  return PRIVATE_ORG_REPO_SLUGS.filter((slug) => found.has(slug));
}

// Read the entire dotted number before checking its parts and range.
function hasInternalAddress(text) {
  for (const match of text.matchAll(/\d+(?:\.\d+)*/g)) {
    const [candidate] = match;
    const before = text.charAt(match.index - 1);
    const after = text.charAt(match.index + candidate.length);
    if (/[A-Za-z0-9]/.test(before + after)) continue;
    const parts = candidate.split(".");
    if (parts.length !== 4 || parts.some((part) => part.length > 3 || Number(part) > 255)) continue;
    const [first, second] = parts.map(Number);
    if (first === 10 || (first === 192 && second === 168)) return true;
  }
  return false;
}

export function checkHygiene(readText, allRelFiles) {
  const findings = [];
  for (const rel of allRelFiles) {
    let text;
    try {
      text = readText(rel);
    } catch {
      continue;
    }
    for (const slug of privateRepoReferences(text)) {
      findings.push({
        rule: "hygiene.private-repo-reference",
        file: rel,
        detail: `references non-public org repo "${slug}" — a public extension repo must not name it.`,
      });
    }
    for (const pattern of INTERNAL_HOSTNAME_PATTERNS) {
      if (pattern.test(text)) {
        findings.push({
          rule: "hygiene.internal-hostname-reference",
          file: rel,
          detail: `matches internal-infra hostname pattern ${pattern} — must not appear in a public repo.`,
        });
      }
    }
    if (hasInternalAddress(text)) {
      findings.push({
        rule: "hygiene.internal-hostname-reference",
        file: rel,
        detail: "references an internal IPv4 address starting with 10 or with 192 followed by 168.",
      });
    }
  }
  return findings;
}
