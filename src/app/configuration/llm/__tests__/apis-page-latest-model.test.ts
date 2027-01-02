/**
 * The default model on core's page of the provider connection (cinatra#5114):
 * "Latest" is the first choice and the one selected when nothing is stored, and
 * a save of another field stores no model then. Core and the pinned extensions
 * are the real ones; the metadata table is held in memory and the provider's
 * model list is answered here.
 */
// Before the switch the page read and saved a row of core itself.
// red-first-expect: There is no database in this test.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";

const table = vi.hoisted(() => ({ rows: new Map<string, string>() }));

vi.mock("@/lib/database-metadata", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/database-metadata")>();
  const { rows } = table;
  const write = (key: string, text: string) => {
    rows.set(key, text);
    return true;
  };
  const readRaw = (key: string) => rows.get(key) ?? null;
  const readValue = <T>(key: string, fallback: T): T => {
    const text = readRaw(key);
    return text ? original.safeParseJson(text, fallback) : fallback;
  };
  const compareAndSwap = (key: string, next: string, expected: string) => readRaw(key) === expected && write(key, next);
  return {
    ...original,
    readMetadataValueInternal: readValue,
    readRawMetadataStringInternal: readRaw,
    writeMetadataValueInternal: (key: string, value: unknown) => void write(key, JSON.stringify(value)),
    writeMetadataValueIfAbsentInternal: (key: string, value: unknown) => !rows.has(key) && write(key, JSON.stringify(value)),
    compareAndSwapMetadataValueInternal: compareAndSwap,
    deleteMetadataValueInternal: (key: string) => void rows.delete(key),
  };
});
// Every statement fails, as it does without a database.
const refuseStatements = vi.hoisted(() => (): never => {
  throw new Error("There is no database in this test.");
});
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesSync: refuseStatements,
}));
vi.mock("@/lib/db/pooled", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesAsync: refuseStatements,
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  revalidatePath: () => undefined,
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));

// The notice of a save is kept in tables that are not here.
vi.mock("@/lib/notifications", () => ({ createNotification: async () => {} }));
vi.mock("@/lib/auth-session", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAdminSession: async () => undefined,
  requireAuthSession: async () => ({ user: { id: "a-person", role: "admin" }, session: {} }),
  getAuthSession: async () => ({ user: { id: "a-person", role: "admin" }, session: {} }),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  redirect: (to: string) => {
    throw new Error("redirect " + to);
  },
}));
vi.mock("@/lib/database", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("../../../../lib/database")),
  readDefaultLlmProviderFromDatabase: () => "openai",
  readDefaultImageProviderFromDatabase: () => null,
  readAgentCreationLlmProviderFromDatabase: () => null,
  readAgentCreationModelFromDatabase: () => null,
}));

const KEY = "fake-page-key-5114";
const ROW = "connector_config:openai";
/** The ids the provider's model list answers with. */
let listed: string[] = [];
let chosen = "";

beforeAll(async () => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "cd".repeat(32));
  vi.stubEnv("NANGO_SECRET_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", KEY);
  vi.stubGlobal("fetch", async () => Response.json({ data: listed.map((id) => ({ id, created: 1 })) }));
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  await import("@/lib/register-host-connector-services");
  // The person of this test may manage the connector.
  const { setExtensionActionGuard } = await import("@cinatra-ai/sdk-extensions");
  setExtensionActionGuard(async () => undefined);
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  await loadStaticBundleExtensions();
  const { defaultModelIdFor } = await import("@cinatra-ai/agents/llm-provider-policy");
  chosen = defaultModelIdFor("openai")!;
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  (await import("@/lib/database")).deleteConnectorConfig("openai");
  table.rows.clear();
  listed = [chosen];
  const { providerConnectionBootstrapPhases } = await import("@/lib/boot/phases/provider-connection-bootstrap");
  await providerConnectionBootstrapPhases()[0]!.run();
});

type Props = { name?: string; value?: string; defaultValue?: string; children?: ReactNode };

function elements(node: ReactNode): Array<ReactElement<Props>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<Props>(node)) return textOf(node.props.children);
  return typeof node === "string" ? node : "";
}

/** The form of the modal as a browser would send it untouched, and the choices of the model field. */
async function page() {
  const { default: APIsPage } = await import("../apis-page");
  const whole = await APIsPage({ searchParams: Promise.resolve({ modal: "openai" }) });
  const modal = elements(whole).find((element) => (element.type as { name?: string }).name === "OpenAIModalContent")!;
  const shown = elements(await (modal.type as () => Promise<ReactNode>)());
  const form = new FormData();
  for (const { props } of shown) {
    if (props.name) form.set(props.name, String(props.defaultValue ?? props.value ?? ""));
  }
  const field = shown.find((element) => element.props.name === "defaultModel")!;
  const choices = elements(field.props.children)
    .filter((element) => typeof element.props.value === "string")
    .map((element) => [element.props.value!, textOf(element.props.children)]);
  return { form, choices };
}

async function save(form: FormData) {
  const { saveLlmProviderConnectionAction } = await import("@/app/campaigns/actions");
  await expect(saveLlmProviderConnectionAction(form)).rejects.toThrow("redirect /configuration/llm?modal=openai");
  return JSON.parse(table.rows.get(ROW)!) as { defaultModel?: string; serviceTier?: string };
}

async function store(defaultModel: string) {
  const { writeConnectorConfigToDatabase } = await import("@/lib/database");
  writeConnectorConfigToDatabase("openai", { ...JSON.parse(table.rows.get(ROW)!), defaultModel });
}

describe("the default model on the page of the provider connection", () => {
  it("offers Latest first, selects it, and a save of the service tier stores no model", async () => {
    const { form, choices } = await page();
    expect(choices[0]).toEqual(["latest", `Latest (${chosen})`]);
    expect(form.get("defaultModel")).toBe("latest");

    form.set("serviceTier", "flex");
    expect(await save(form)).toMatchObject({ serviceTier: "flex", defaultModel: "" });
  });

  it("keeps a stored model selected through a save, listed by the key or not", async () => {
    await store(chosen);
    expect((await page()).form.get("defaultModel")).toBe(chosen);
    await store("made-up-model-the-key-does-not-list");
    const { form } = await page();
    expect(form.get("defaultModel")).toBe("made-up-model-the-key-does-not-list");
    form.set("serviceTier", "flex");
    expect(await save(form)).toMatchObject({ defaultModel: "made-up-model-the-key-does-not-list" });
  });

  it("leaves the text field empty when nothing is stored, and saves an emptied field as Latest", async () => {
    // No listed model: the page shows the text field.
    await store("");
    const row = JSON.parse(table.rows.get(ROW)!);
    const { writeConnectorConfigToDatabase } = await import("@/lib/database");
    writeConnectorConfigToDatabase("openai", { ...row, availableModels: [] });
    listed = [];
    const empty = await page();
    expect(empty.choices).toEqual([]);
    expect(empty.form.get("defaultModel")).toBe("");

    await store("made-up-old-model");
    const filled = await page();
    expect(filled.form.get("defaultModel")).toBe("made-up-old-model");
    filled.form.set("defaultModel", "");
    listed = [chosen];
    expect(await save(filled.form)).toMatchObject({ defaultModel: "" });
  });
});
