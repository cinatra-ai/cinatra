import type { Metadata } from "next";
import { Suspense, type ComponentType } from "react";
import { ManagedApiCard } from "@cinatra-ai/sdk-ui/connect";
import Link from "next/link";

import { maskApiKey } from "./mask-api-key";
import { getNangoFrontendConfig, getNangoStatus, getPrimarySavedNangoConnection } from "@/lib/nango-system";
import { PageHeader } from "@/components/page-header";
import { PageContent } from "@/components/page-content";
import { Main } from "@/components/layout/main";
import { saveLlmProviderConnectionAction } from "@/app/campaigns/actions";
// S3 (cinatra#2388): the Administration selector offers every provider that may
// be the default, serialized for the client card. The list holds only providers
// whose connector is active and declares it (cinatra#5115).
import { LLM_PROVIDERS, allowedModelIdsFor, defaultCapableProviders, defaultModelIdFor } from "@cinatra-ai/agents/llm-provider-policy";
import { Label } from "@/components/ui/label";
import { readDefaultLlmProviderFromDatabase, readDefaultImageProviderFromDatabase, readAgentCreationLlmProviderFromDatabase, readAgentCreationModelFromDatabase, isAgentCreationPinActive } from "@/lib/database";
import { isAppDevelopmentMode } from "@/lib/runtime-mode";
import {
  OPENAI_PARTIAL_SAVE_NOTICE_CODE,
  OPENAI_PARTIAL_SAVE_NOTICE_MESSAGE,
} from "@/lib/openai-partial-save-notice";
import { SearchParamToast } from "@/components/search-param-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DefaultProvidersCard } from "@/app/configuration/llm/_default-llm-select";
// S5 (cinatra#2390): the native-skills probe, demoted out of the setup gate
// into an on-demand Administration diagnostic.
import { AnthropicDiagnosticsCard } from "@/app/configuration/llm/anthropic-diagnostics-card";
import { Input } from "@/components/ui/input";
import { BoundedSelectContent } from "@/components/bounded-overlays";
import {
  Select,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { FieldGroup, Field, FieldLabel, FieldDescription } from "@/components/ui/field";
import { redirect } from "next/navigation";
import { getConnectorSetupHref } from "@/lib/connectors-registry.server";
import { ConnectorSettingsDialog } from "@/components/connector-settings-dialog";
// Connector status reads, model lists, and settings components resolve through
// the generated extension manifest (entry modules + settings-page loaders) —
// this page names no connector package. The structural types below are the
// export shapes this surface consumes (its host↔connector data contract).
import { loadConnectorModule } from "@/lib/connector-modules.server";
import { getConnectorSettingsPageLoader } from "@/lib/connector-setup-pages";
import { isDegradedExtensionLoad } from "@/lib/extension-load-guard";

type ProviderStatus = { status: string };

type AnthropicConnectorModule = {
  getAnthropicAPIStatus: () => ProviderStatus;
};

type GeminiConnectorModule = {
  getGeminiAPIStatus: () => ProviderStatus;
};

type OpenAIConnectionSnapshot = {
  apiKey?: string;
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  promptCachingEnabled?: boolean;
  availableModels?: string[];
};

type OpenAIConnectorModule = {
  /** The saved settings, without the key (cinatra#5114). */
  readStoredOpenAISettings: () => (OpenAIConnectionSnapshot & { serviceTier?: string }) | null;
  getConfiguredOpenAIConnection: (
    connection?: OpenAIConnectionSnapshot,
  ) => Promise<OpenAIConnectionSnapshot | null>;
  isOpenAIConnectionReady: (connection?: OpenAIConnectionSnapshot) => boolean;
  listAvailableOpenAIModels: (input: {
    projectId?: string;
    organizationId?: string;
  }) => Promise<string[]>;
  filterVisibleOpenAIModels: (models: string[]) => string[];
  filterSelectableOpenAIModels: (models: string[]) => string[];
  getDefaultOpenAIServiceTier: () => string;
  /** The model of a connection that names none: the latest one of the key. */
  resolveOpenAIDefaultModel: (connection: OpenAIConnectionSnapshot) => Promise<string>;
  /** The value of the "Latest" choice; a save stores no model for it. */
  LATEST_MODEL_OPTION: string;
  OPENAI_SERVICE_TIER_OPTIONS: Array<{ value: string; label: string }>;
};

type SettingsContentProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

async function loadSettingsComponent(
  slug: string,
  exportName: string,
): Promise<ComponentType<SettingsContentProps> | null> {
  const loader = getConnectorSettingsPageLoader(slug);
  if (!loader) return null;
  const ns = await loader();
  if (isDegradedExtensionLoad(ns)) {
    // cinatra#7: absent optional settings module — degrade to "no page".
    console.warn(
      `[llm-apis] settings module for "${slug}" is absent post-build — skipping (${ns.reason})`,
    );
    return null;
  }
  const mod = ns as Record<string, unknown>;
  const component = mod[exportName];
  return typeof component === "function"
    ? (component as ComponentType<SettingsContentProps>)
    : null;
}
// ---------------------------------------------------------------------------
// OpenAI modal content — async server component (backs ?modal=openai overlay)
// ---------------------------------------------------------------------------

async function OpenAIModalContent() {
  const openai = await loadConnectorModule<OpenAIConnectorModule>("openai-connector");
  if (!openai) return null;
  const connection = openai.readStoredOpenAISettings() ?? undefined;
  const nangoStatus = getNangoStatus();
  const nangoFrontendConfig = getNangoFrontendConfig();
  const defaultServiceTier = openai.getDefaultOpenAIServiceTier();
  const configuredConnection = await openai.getConfiguredOpenAIConnection();
  const isConnected = openai.isOpenAIConnectionReady(configuredConnection ?? connection ?? undefined);
  const connectionServiceReady = nangoStatus.status === "connected";
  const hasNangoConnection = Boolean(getPrimarySavedNangoConnection("openai"));
  // Masked identification of the key actually in use (cinatra#1690) — masked
  // SERVER-side; the raw key never reaches the client.
  const maskedApiKey = maskApiKey(configuredConnection?.apiKey);
  let availableModels = connection?.availableModels ?? configuredConnection?.availableModels ?? [];
  if (configuredConnection?.apiKey) {
    try {
      const fetchedModels = await openai.listAvailableOpenAIModels({
        projectId: configuredConnection.projectId,
        organizationId: configuredConnection.organizationId,
      });
      if (fetchedModels.length > 0) {
        availableModels = fetchedModels;
      }
    } catch {
      // Keep the last validated model list if the live refresh fails.
    }
  }
  // With no saved default model the picker shows "Latest", as the connector's own
  // page does (cinatra#5115: core keeps no default model id).
  const storedModel = connection?.defaultModel ?? "";
  const latestModel = configuredConnection
    ? await openai.resolveOpenAIDefaultModel({ ...configuredConnection, defaultModel: undefined })
    : defaultModelIdFor("openai");

  availableModels = openai.filterVisibleOpenAIModels(availableModels);
  const selectableModels = new Set(openai.filterSelectableOpenAIModels(availableModels));
  const promptCachingEnabled = configuredConnection?.promptCachingEnabled ?? isAppDevelopmentMode();

  return (
    <ConnectorSettingsDialog closeHref="/configuration/llm">
      <ManagedApiCard
        connectorKey="openai"
        title="OpenAI API"
        description="Connect your OpenAI account to power Cinatra's AI features."
        badge={isConnected ? "Connected" : hasNangoConnection ? "API key provided" : "Setup required"}
        isConnected={hasNangoConnection || isConnected}
        usesConnectUI={true}
        connectLabel="Add API key"
        reconnectLabel="Update API key"
        reconnectConnectionId={getPrimarySavedNangoConnection("openai")?.connectionId}
        connectSettings={nangoFrontendConfig}
        connectionServiceReady={connectionServiceReady}
        naked
      >
        {maskedApiKey ? (
          <p className="mt-4 text-sm" data-testid="openai-connected-key">
            Connected key:{" "}
            <span className="font-mono">{maskedApiKey}</span>
          </p>
        ) : null}
        <form action={saveLlmProviderConnectionAction} className="mt-5 grid items-start gap-4 border-t border-line pt-5 sm:grid-cols-2">
          <Input type="hidden" name="redirectTo" value="/configuration/llm?modal=openai" />
          {/* These are OPENAI's identifiers (proj_… / org-…), forwarded as
              OpenAI request headers — NOT Cinatra's own project/organization
              nouns. The qualified labels + helper copy exist to break that
              collision (cinatra#1692; copy restored from the connector's
              settings-page.tsx, which never renders here). */}
          <Field>
            <FieldLabel>OpenAI Project ID (optional)</FieldLabel>
            <Input name="projectId" defaultValue={connection?.projectId ?? ""} placeholder="proj_…" />
            <FieldDescription>
              Scope API usage to a specific OpenAI project — not a Cinatra
              project. Leave blank to use the key&apos;s default. Find it under{" "}
              <Link
                href="https://platform.openai.com/settings/organization/projects"
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary underline"
              >
                OpenAI platform settings
              </Link>
              .
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel>OpenAI Organization ID (optional)</FieldLabel>
            <Input name="organizationId" defaultValue={connection?.organizationId ?? ""} placeholder="org-…" />
            <FieldDescription>
              Scope to a specific OpenAI organization — not a Cinatra
              organization. Leave blank to use the key&apos;s default.
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel>Service tier</FieldLabel>
            <Select
              name="serviceTier"
              defaultValue={connection?.serviceTier ?? defaultServiceTier}
            >
              <SelectTrigger className="w-full rounded-control border border-line bg-surface-strong px-4 py-3">
                <SelectValue />
              </SelectTrigger>
              <BoundedSelectContent>
                {openai.OPENAI_SERVICE_TIER_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </BoundedSelectContent>
            </Select>
          </Field>
          <Field>
            <FieldLabel>Default model</FieldLabel>
            {availableModels.length > 0 ? (
              <>
                <Select name="defaultModel" defaultValue={storedModel || openai.LATEST_MODEL_OPTION}>
                  <SelectTrigger className="w-full rounded-control border border-line bg-surface-strong px-4 py-3">
                    <SelectValue />
                  </SelectTrigger>
                  <BoundedSelectContent>
                    <SelectItem value={openai.LATEST_MODEL_OPTION}>{`Latest (${latestModel})`}</SelectItem>
                    {/* A stored model stays a choice, also when the key does not list it. */}
                    {storedModel && !availableModels.includes(storedModel) ? (
                      <SelectItem value={storedModel}>{storedModel}</SelectItem>
                    ) : null}
                    {availableModels.map((model) => (
                      <SelectItem key={model} value={model} disabled={!selectableModels.has(model) && model !== storedModel}>
                        {model}
                      </SelectItem>
                    ))}
                  </BoundedSelectContent>
                </Select>
              </>
            ) : (
              <>
                <Input type="hidden" name="emptyModelChoice" value={openai.LATEST_MODEL_OPTION} />
                <Input name="defaultModel" defaultValue={storedModel} />
                <span className="text-xs font-normal text-muted-foreground">
                  Save a working key first to load available models.
                </span>
              </>
            )}
          </Field>
          <Field>
            <FieldLabel>Prompt caching</FieldLabel>
            <Select
              name="promptCachingEnabled"
              defaultValue={promptCachingEnabled ? "on" : "off"}
            >
              <SelectTrigger className="w-full rounded-control border border-line bg-surface-strong px-4 py-3">
                <SelectValue />
              </SelectTrigger>
              <BoundedSelectContent>
                <SelectItem value="on">Enabled</SelectItem>
                <SelectItem value="off">Disabled</SelectItem>
              </BoundedSelectContent>
            </Select>
          </Field>
          <div className="sm:col-span-2 flex justify-end">
            <Button type="submit">Save</Button>
          </div>
        </form>
      </ManagedApiCard>
    </ConnectorSettingsDialog>
  );
}

// ---------------------------------------------------------------------------
// Gemini connection is configured on the connector's own setup page
// (/connectors/cinatra-ai/gemini-connector/setup). The host LLM page only shows
// connected status (getGeminiAPIStatus) and links there — it never imports the
// connector's setup form/action by name (IoC mirror gate: core must not
// name an extension's setup/action code).
// ---------------------------------------------------------------------------

type APIsPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

function pickSearchParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export const metadata: Metadata = { title: "LLM" };

export default async function APIsPage({ searchParams }: APIsPageProps) {
  const [anthropic, gemini, openai, resolvedSearchParams] = await Promise.all([
    loadConnectorModule<AnthropicConnectorModule>("anthropic-connector"),
    loadConnectorModule<GeminiConnectorModule>("gemini-connector"),
    loadConnectorModule<OpenAIConnectorModule>("openai-connector"),
    (searchParams ?? Promise.resolve({})) as Promise<Record<string, string | string[] | undefined>>,
  ]);
  const claudeStatus: ProviderStatus = anthropic?.getAnthropicAPIStatus() ?? {
    status: "not_connected",
  };
  const geminiStatus: ProviderStatus = gemini?.getGeminiAPIStatus() ?? {
    status: "not_connected",
  };
  const configuredOpenAIConnection = (await openai?.getConfiguredOpenAIConnection()) ?? null;
  const currentDefaultProvider = readDefaultLlmProviderFromDatabase();
  const openaiConnected = Boolean(configuredOpenAIConnection?.apiKey);
  const anthropicConnected = claudeStatus.status === "connected";
  const geminiConnected = geminiStatus.status === "connected";

  // Compute smart default for image generation provider.
  // Priority: saved preference (if still connected) → Gemini → OpenAI.
  const savedImageProvider = readDefaultImageProviderFromDatabase();
  const imageProviderConnected: Record<string, boolean> = {
    openai: openaiConnected,
    anthropic: anthropicConnected,
    gemini: geminiConnected,
  };
  const currentImageProvider: string =
    savedImageProvider && imageProviderConnected[savedImageProvider]
      ? savedImageProvider
      : geminiConnected
        ? "gemini"
        : "openai";

  const modal = pickSearchParam(resolvedSearchParams.modal);

  // External-MCP config carved out into the "MCP Servers" connector (cinatra#612):
  // its UI now lives on the connector's setup page. The legacy
  // `/configuration/llm?modal=external-mcp` deep link redirects there (mirrors
  // src/app/configuration/llm/[apiSlug]/page.tsx). The host-owned
  // external_mcp_servers registry + create/delete actions stay HOST-side; the
  // connector reaches them through the @cinatra-ai/host:external-mcp-registry
  // capability.
  if (modal === "external-mcp") {
    const href = getConnectorSetupHref("mcp-server-connector");
    redirect(href ?? "/connectors");
  }

  // Settings components resolve through the generated settings-page loader map
  // only when their modal is requested.
  const LinkedInSettings =
    modal === "linkedin"
      ? await loadSettingsComponent("linkedin-connector", "LinkedInSettingsPage")
      : null;
  const AnthropicSettings =
    modal === "anthropic"
      ? await loadSettingsComponent("anthropic-connector", "AnthropicSettingsContent")
      : null;

  return (
    <>
      <Main className="min-h-screen">
        <PageHeader title="LLM" />
        <PageContent className="flex flex-col gap-6 pb-8">

          <section className="flex flex-col gap-4">
            {/* Provider connection cards moved to /connectors — see /connectors/openai,
                /connectors/gemini, /connectors/anthropic. The ?modal= overlay hosts
                below are kept for bookmark continuity. */}
            <Card className="border-line bg-surface backdrop-blur-none">
              <CardContent className="p-6">
                <DefaultProvidersCard
                  defaultLlmProvider={currentDefaultProvider}
                  defaultCapableProviders={defaultCapableProviders()}
                  defaultImageProvider={currentImageProvider}
                  openaiConnected={openaiConnected}
                  anthropicConnected={anthropicConnected}
                  geminiConnected={geminiConnected}
                  // The models each provider's active connector declares, the
                  // same lookup as in the agent-creation action (cinatra#5115).
                  // `defaultCapable` governs the global default only.
                  agentCreationModels={Object.fromEntries(
                    LLM_PROVIDERS.map((provider) => [provider, [...(allowedModelIdsFor(provider) ?? [])]]),
                  )}
                  agentCreationProvider={readAgentCreationLlmProviderFromDatabase()}
                  agentCreationModel={readAgentCreationModelFromDatabase()}
                  // The per-purpose agent-creation override is an inert subsystem
                  // (isAgentCreationPinActive() is hardcoded false). Hide its admin
                  // inputs until the readiness gate flips so operators cannot set a
                  // value that no live LLM call consumes.
                  agentCreationPinActive={isAgentCreationPinActive()}
                />
              </CardContent>
            </Card>

            {/* Anthropic diagnostics (S5, cinatra#2390): the native-skills
                probe as a NON-BLOCKING run-on-demand action with a classified
                result. Rendered only when an Anthropic connection exists —
                there is nothing to probe without one. */}
            {anthropicConnected ? (
              <Card className="border-line bg-surface backdrop-blur-none">
                <CardContent className="p-6">
                  <AnthropicDiagnosticsCard />
                </CardContent>
              </Card>
            ) : null}
          </section>

          <Suspense fallback={null}>
            {/* Codes-only flash: the connector save actions redirect here with
                ?saved=<provider>. A single static message covers every provider
                (no value → fires on any non-empty `saved`), so URL-supplied text
                is never toasted. */}
            {/* `?notice=<code>` is the PARTIAL-SAVE channel (cinatra#2094 F9):
                this modal posts to the plain `saveLlmProviderConnectionAction` with
                `redirectTo=/configuration/llm?modal=openai`, so a save that stored
                a live-validated key but could not complete the connection-service
                copy lands back HERE. Without this entry that outcome would render
                as a clean success on this surface and survive only in the
                notification centre — the exact silent success the reporting exists
                to prevent. The schema-config admin surface gets the same outcome
                as the connector's `savedWithoutConnectionService` banner instead. */}
            <SearchParamToast
              toasts={[
                { param: "saved", message: "The API connection was saved." },
                {
                  param: "notice",
                  value: OPENAI_PARTIAL_SAVE_NOTICE_CODE,
                  message: OPENAI_PARTIAL_SAVE_NOTICE_MESSAGE,
                  variant: "warning" as const,
                },
                // S3 (cinatra#2388): the provider-change transition's CLASSIFIED
                // conflict (a pending setup claim / a concurrent transition) —
                // codes-only, a static message, never URL-derived text.
                {
                  param: "error",
                  value: "provider-change-conflict",
                  message:
                    "The provider was not changed: an AI-setup run (or another provider change) is completing right now. Retry once it finishes.",
                  variant: "error" as const,
                },
                {
                  param: "error",
                  value: "provider-not-active",
                  message: "The provider was not changed: its connector is not installed or active.",
                  variant: "error" as const,
                },
              ]}
            />
          </Suspense>

        </PageContent>
      </Main>

      {LinkedInSettings ? (
        <LinkedInSettings searchParams={searchParams} />
      ) : null}

      {modal === "openai" ? (
        <OpenAIModalContent />
      ) : null}

      {AnthropicSettings ? (
        <ConnectorSettingsDialog closeHref="/configuration/llm">
          <AnthropicSettings searchParams={searchParams} />
        </ConnectorSettingsDialog>
      ) : null}

    </>
  );
}
