// The assistant declaration of `cinatra/config.json`, and the `protected`
// domain both config validators accept. The connector access config gate
// (scripts/audit/) reads them from here and exports them under the same names.

/**
 * MIRROR of `packages/sdk-extensions/src/extension-protection.ts` — the generic,
 * KIND-AGNOSTIC `protected` declaration domain (cinatra#1927). A TOP-LEVEL
 * boolean sibling of `access` / `assistant`, accepted structurally by BOTH file
 * validators below and interpreted by neither. Fail-closed: present-but-not-a-
 * boolean is a finding (never coerced). Kept self-contained here (a .mjs gate
 * cannot import the package's .ts); the mirror tests pin the two in agreement.
 */
export const EXTENSION_PROTECTION_KEY = "protected";

/** Validate the `protected` domain of a parsed config. Returns error strings. */
export function validateProtectionDeclaration(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  if (!(EXTENSION_PROTECTION_KEY in parsed)) return [];
  const value = parsed[EXTENSION_PROTECTION_KEY];
  if (value === undefined || typeof value === "boolean") return [];
  return [
    `\`${EXTENSION_PROTECTION_KEY}\` must be a boolean (got ${JSON.stringify(value)}) — fail-closed, never coerced`,
  ];
}

// ---------------------------------------------------------------------------
// Assistant declaration mirror (cinatra#1874, Epic #1873 W1).
//
// An assistant is an `agent`-kind extension whose cinatra/config.json carries an
// `assistant` block. This gate ALSO scans agent packages and fails RED on a
// MALFORMED assistant block (AC#6). Kept self-contained here (a .mjs gate cannot
// import the package's .ts) — it MIRRORS `safeParseAssistantDeclaration` in
// `packages/sdk-extensions/src/assistant-declaration.ts` (the authoritative zod
// source). `scripts/audit/__tests__/assistant-declaration-gate.test.mjs` pins the
// two in agreement against a shared fixture matrix; do not change one validator
// without the other.
//
// A schema-valid block ALWAYS projects to a valid assistant_config (persona +
// skillBundle are required in both; the strict block strips nothing extra), so
// this file/block mirror is sufficient — no projection re-validation is needed.
// ---------------------------------------------------------------------------

/** The only `formatVersion` / assistant-block `abiVersion` understood. */
export const ASSISTANT_DECLARATION_FORMAT_VERSION = 1;
export const ASSISTANT_DECLARATION_ABI_VERSION = 1;
export const ASSISTANT_LAUNCH_KINDS = ["local", "remote"];
export const ASSISTANT_DELIVERY_KINDS = ["host-runtime", "webhook", "mcp-poll"];
export const ASSISTANT_MCP_RESTRICTIONS = ["org-members", "platform-admins"];
/** A normalized flat namespace token (mirror of the SDK `FLAT_TOKEN_RE`). */
export const FLAT_TOKEN_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;

/** Cheap presence probe (mirror of the SDK `hasAssistantBlock`): does this parsed
 *  config.json declare an assistant? Does NOT validate the block. */
export function hasAssistantBlock(parsed) {
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    "assistant" in parsed &&
    parsed.assistant !== undefined &&
    parsed.assistant !== null
  );
}

/** The assistant/executor exclusion: the message both gates report. */
export const ASSISTANT_EXECUTOR_EXCLUSION_MESSAGE =
  "declares both an assistant block and an access block (connector-executor content); " +
  "the product refuses to install that package (an assistant has no executor of its own): " +
  "ship it as an assistant or as a connector, not both";

/**
 * MIRROR of the host's executor signal (`hasConnectorExecutor` in
 * `src/lib/assistant-declaration-host.ts`): does this parsed config.json carry a
 * non-null `access` block? With an assistant block beside it, the product
 * refuses the install (`assertAssistantInstallConstraints`).
 */
export function hasConnectorExecutorBlock(parsed) {
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    "access" in parsed &&
    parsed.access !== undefined &&
    parsed.access !== null
  );
}

/**
 * Validate a parsed cinatra/config.json's assistant DOMAIN for `packageName`.
 * Returns an array of error strings (empty = ok — i.e. `{ ok:true }` from
 * `safeParseAssistantDeclaration`, whether or not an assistant block is present).
 * MIRRORS `safeParseAssistantDeclaration` — the file schema
 * `{ formatVersion, access?, assistant? }` (`.strict()`) plus the `.strict()`
 * assistant block. Do not change one without the other (the gate test pins
 * agreement). `access` is validated by {@link validateAccessConfig}, not here.
 */
export function validateAssistantConfig(parsed, packageName) {
  const errors = [];
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  const isNeStr = (v) => typeof v === "string" && v.length > 0;
  const isNeStrArray = (v) => Array.isArray(v) && v.every((x) => isNeStr(x));
  if (!isObj(parsed)) return ["top-level must be a JSON object"];
  if (parsed.formatVersion !== ASSISTANT_DECLARATION_FORMAT_VERSION) {
    errors.push(`\`formatVersion\` must be EXACTLY ${ASSISTANT_DECLARATION_FORMAT_VERSION} (got ${JSON.stringify(parsed.formatVersion)})`);
  }
  for (const key of Object.keys(parsed)) {
    if (
      key !== "formatVersion" &&
      key !== "access" &&
      key !== "assistant" &&
      key !== EXTENSION_PROTECTION_KEY
    ) {
      errors.push(`unknown top-level key "${key}" (fail-closed: unknown domains hard-fail)`);
    }
  }
  // cinatra#1927: the generic protection domain is a known top-level sibling.
  // One at a time: a very long list spread into a call overflows the stack.
  for (const error of validateProtectionDeclaration(parsed)) errors.push(error);
  if (!("assistant" in parsed) || parsed.assistant === undefined) return errors;
  const block = parsed.assistant;
  if (!isObj(block)) {
    errors.push("`assistant` must be an object");
    return errors;
  }
  const known = new Set([
    "abiVersion", "displayName", "preferredTag", "persona", "skillBundle",
    "allowedTools", "allowedAgents", "modelPrefs", "mcp", "launch", "delivery",
  ]);
  for (const key of Object.keys(block)) {
    if (!known.has(key)) errors.push(`unknown key "assistant.${key}" (fail-closed: strict)`);
  }
  if (block.abiVersion !== ASSISTANT_DECLARATION_ABI_VERSION) {
    errors.push(`\`assistant.abiVersion\` must be EXACTLY ${ASSISTANT_DECLARATION_ABI_VERSION} (got ${JSON.stringify(block.abiVersion)})`);
  }
  if (!isNeStr(block.displayName)) errors.push("`assistant.displayName` must be a non-empty string");
  if (typeof block.preferredTag !== "string" || !FLAT_TOKEN_RE.test(block.preferredTag)) {
    errors.push(`\`assistant.preferredTag\` must be a normalized flat token (got ${JSON.stringify(block.preferredTag)})`);
  }
  if (!isNeStr(block.persona)) errors.push("`assistant.persona` must be a non-empty string");
  if (!isNeStrArray(block.skillBundle)) errors.push("`assistant.skillBundle` must be an array of non-empty strings");
  if (block.allowedTools !== undefined && !isNeStrArray(block.allowedTools)) {
    errors.push("`assistant.allowedTools` must be an array of non-empty strings");
  }
  if (block.allowedAgents !== undefined && !isNeStrArray(block.allowedAgents)) {
    errors.push("`assistant.allowedAgents` must be an array of non-empty strings");
  }
  if (block.modelPrefs !== undefined) {
    if (!isObj(block.modelPrefs)) {
      errors.push("`assistant.modelPrefs` must be an object");
    } else {
      for (const key of Object.keys(block.modelPrefs)) {
        if (key !== "provider" && key !== "model" && key !== "temperature") {
          errors.push(`unknown key "assistant.modelPrefs.${key}" (fail-closed: strict)`);
        }
      }
      if (block.modelPrefs.provider !== undefined && !isNeStr(block.modelPrefs.provider)) {
        errors.push("`assistant.modelPrefs.provider` must be a non-empty string");
      }
      if (block.modelPrefs.model !== undefined && !isNeStr(block.modelPrefs.model)) {
        errors.push("`assistant.modelPrefs.model` must be a non-empty string");
      }
      if (block.modelPrefs.temperature !== undefined &&
        (typeof block.modelPrefs.temperature !== "number" || block.modelPrefs.temperature < 0 || block.modelPrefs.temperature > 2)) {
        errors.push("`assistant.modelPrefs.temperature` must be a number in [0,2]");
      }
    }
  }
  if (block.mcp !== undefined) {
    if (!isObj(block.mcp)) {
      errors.push("`assistant.mcp` must be an object");
    } else {
      for (const key of Object.keys(block.mcp)) {
        if (key !== "enabled" && key !== "restriction") {
          errors.push(`unknown key "assistant.mcp.${key}" (fail-closed: strict)`);
        }
      }
      if (block.mcp.enabled !== undefined && typeof block.mcp.enabled !== "boolean") {
        errors.push("`assistant.mcp.enabled` must be a boolean");
      }
      if (block.mcp.restriction !== undefined && !ASSISTANT_MCP_RESTRICTIONS.includes(block.mcp.restriction)) {
        errors.push(`\`assistant.mcp.restriction\` must be one of ${JSON.stringify(ASSISTANT_MCP_RESTRICTIONS)}`);
      }
    }
  }
  if (!isObj(block.launch)) {
    errors.push("`assistant.launch` must be an object");
  } else {
    for (const key of Object.keys(block.launch)) {
      if (key !== "kind" && key !== "targetProvider") {
        errors.push(`unknown key "assistant.launch.${key}" (fail-closed: strict)`);
      }
    }
    if (!ASSISTANT_LAUNCH_KINDS.includes(block.launch.kind)) {
      errors.push(`\`assistant.launch.kind\` must be one of ${JSON.stringify(ASSISTANT_LAUNCH_KINDS)}`);
    }
    if (block.launch.targetProvider !== undefined && !isNeStr(block.launch.targetProvider)) {
      errors.push("`assistant.launch.targetProvider` must be a non-empty string");
    }
  }
  if (!isObj(block.delivery)) {
    errors.push("`assistant.delivery` must be an object");
  } else {
    for (const key of Object.keys(block.delivery)) {
      if (key !== "kind") errors.push(`unknown key "assistant.delivery.${key}" (fail-closed: strict)`);
    }
    if (!ASSISTANT_DELIVERY_KINDS.includes(block.delivery.kind)) {
      errors.push(`\`assistant.delivery.kind\` must be one of ${JSON.stringify(ASSISTANT_DELIVERY_KINDS)}`);
    }
  }
  return errors;
}
