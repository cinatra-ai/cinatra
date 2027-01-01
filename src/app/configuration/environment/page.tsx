import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";

import { listAgentPackages, listExtensionPackages } from "@cinatra-ai/registries";

import { SearchParamToast } from "@/components/search-param-toast";
import { INSTANCE_FLASH_TOASTS } from "../instance/instance-flash";
import { REGISTRIES_FLASH_TOASTS } from "./registries-flash";
import { SettingsTabNav } from "@/components/settings-tab-nav";
import { Main } from "@/components/layout/main";
import { PageHeader } from "@/components/page-header";
import { PageContent } from "@/components/page-content";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import { requireAdminSession } from "@/lib/auth-session";
import { readInstanceIdentity } from "@/lib/instance-identity-store";
import { getEffectiveViewerScope, hasConsumerOrVendorMarketplaceToken } from "@/lib/marketplace-credentials";
import { getAppRuntimeMode } from "@/lib/runtime-mode";
import { buildTabs, resolveEnvTab } from "./environment-tabs";
import { loadVerdaccioConfigForReads } from "@/lib/verdaccio-config";
import { AlertDescription, AlertTitle } from "@/components/ui/alert";
import { StatusAlert } from "@/components/status-alert";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { InstanceSetupRequiredCard } from "@/components/instance-setup-required-card";
import {
  InstanceNamespaceInput,
  NamespaceValidationProvider,
} from "@/app/setup/name/instance-namespace-input";

import { editVendorAction, renameInstanceNamespaceAction } from "../instance/actions";
import { RenameConfirmation } from "../instance/rename-confirmation";
import { ReconciliationMount } from "../instance/reconciliation-mount";
import {
  getNamespaceMutabilityCopy,
  getNetworkParticipationCopy,
  isMarketplaceManagedInstance,
} from "@/lib/instance-identity-copy";
import { MarketplacePublishCard } from "./marketplace-publish-card";
import { MarketplaceConnectionCard } from "./marketplace-connection-card";
import { BecomeAVendorCard } from "./become-a-vendor-card";
import { VendorApplicationStatusCard } from "./vendor-application-status-card";
import { InstanceSaveButton } from "./instance-save-button";
import { connectionCardIdentity, statusCardIdentity, vendorCardIdentity } from "./card-identity";
import { getMarketplaceTermsAcceptance } from "@/lib/marketplace-terms";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Environment" };

type SearchParams = Record<string, string | string[] | undefined>;

export default async function EnvironmentSettingsPage({
  searchParams,
}: {
  searchParams?: Promise<SearchParams>;
}) {
  const session = await requireAdminSession();

  const tabs = buildTabs();
  const params = await (searchParams ?? Promise.resolve({} as SearchParams));
  const rawTab = (Array.isArray(params.tab) ? params.tab[0] : params.tab) ?? "mode";
  // The retired `?tab=connections|credentials` continuity handling lives in
  // ./environment-tabs (pure + unit-tested).
  const { tab, requestedConnections } = resolveEnvTab(rawTab, tabs);
  const activeContent =
    tab === "instance" ? (
      await InstanceTabContent()
    ) : tab === "registries" ? (
      // Called directly (not `<RegistriesTabContent ... />`) — same reasoning
      // as the InstanceTabContent call above: an async server "component"
      // rendered via JSX stays an unexpanded element boundary for the
      // render-tree-walking test helpers used across this codebase (see
      // src/app/configuration/instance/__tests__/page.test.tsx), while a
      // direct call inlines its resolved element tree here.
      await RegistriesTabContent({ params, defaultContactEmail: session.user.email ?? null })
    ) : (
      // tab === "mode" (incl. the retired connections/credentials fallback).
      <ModeTabContent
        connectionsRedirectFromTab={requestedConnections ? rawTab : null}
      />
    );

  return (
    <Main className="min-h-screen">
      <PageHeader
        title="Environment"
        description="Runtime mode, instance identity, and registry connections for this workspace."
        divider={false}
      />
      <PageContent className="flex flex-col gap-6 pb-8">
        <SettingsTabNav tabs={tabs} activeTab={tab} basePath="/configuration/environment" />
        {activeContent}
      </PageContent>
    </Main>
  );
}

function ModeTabContent({
  connectionsRedirectFromTab = null,
}: {
  /** Set to "connections" or "credentials" when the user arrived with
   *  that tab in the URL and the page redirected them here because the
   *  Connections tab is retired (cinatra#35) — connection-service
   *  configuration lives on /setup/secrets. `null` for normal Mode
   *  visits. */
  connectionsRedirectFromTab?: string | null;
} = {}) {
  const appRuntimeMode = getAppRuntimeMode();
  const isEnvLocalBacked = process.env.NODE_ENV !== "production";
  const modeLabel = appRuntimeMode === "production" ? "Production" : "Development";
  const modeDescription =
    appRuntimeMode === "production"
      ? "Production setup commands and production-style runtime behavior are active."
      : "Local development behavior is active, including development setup helpers.";

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      {connectionsRedirectFromTab ? (
        // Explicit-redirect notice for users who arrive via a stale
        // `?tab=connections|credentials` URL (a bookmark / external link, or
        // a "configure connection service" CTA from an extension pinned to a
        // pre-cinatra#66 sdk-ui — current CTAs point at /setup/secrets).
        // The Connections tab is retired (cinatra#35): the connection
        // service is configured on /setup/secrets (or via env vars), and
        // credentials live on the per-connector setup pages.
        <StatusAlert className="rounded-panel">
          <AlertTitle>The Connections tab moved</AlertTitle>
          <AlertDescription>
            You followed a link to <code className="font-mono text-xs">?tab={connectionsRedirectFromTab}</code>,
            but the Connections tab has been retired. To configure the
            connection service, use{" "}
            {/* cinatra#2502 — the wizard step is named "Secrets"; a link
                labelled with the step's old name sends the operator looking
                for a pill the rail no longer draws. */}
            <Link href="/setup/secrets" className="underline underline-offset-4">
              Setup &gt; Secrets
            </Link>{" "}
            (or set the corresponding environment variables). Per-connector
            credentials live on each connector&apos;s setup page.
          </AlertDescription>
        </StatusAlert>
      ) : null}
      <StatusAlert tone={appRuntimeMode === "production" ? "default" : "success"} className="rounded-panel">
        <AlertTitle className="flex items-center gap-2">
          Runtime mode
          <Badge variant={appRuntimeMode === "production" ? "secondary" : "default"}>{modeLabel}</Badge>
        </AlertTitle>
        <AlertDescription>{modeDescription}</AlertDescription>
      </StatusAlert>

      <Card className="border-line bg-surface backdrop-blur-none">
        <CardHeader>
          <CardTitle>Configuration source</CardTitle>
          <CardDescription className="leading-6">
            Set <code className="font-mono text-xs">CINATRA_RUNTIME_MODE</code> in{" "}
            <code className="font-mono text-xs">{isEnvLocalBacked ? ".env.local" : "the deployment environment"}</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm leading-6 text-muted-foreground">
          <p>
            Accepted values are <code className="font-mono text-xs">development</code> and{" "}
            <code className="font-mono text-xs">production</code>. Use{" "}
            <code className="font-mono text-xs">development</code> for local and non-production work, and{" "}
            <code className="font-mono text-xs">production</code> for production-style operation.
          </p>
          <p>
            Local development reads <code className="font-mono">.env.local</code>; production hosts usually inject the same
            variable through their environment settings.
          </p>
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-foreground">Dev tools</h3>
            <p>
            In development mode, the top bar also includes a tools icon with small helpers for local troubleshooting and
            cleanup.
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

async function InstanceTabContent() {
  const identity = readInstanceIdentity();

  if (!identity) {
    return (
      <Card className="border-line bg-surface backdrop-blur-none">
        <CardHeader>
          <CardTitle>Not configured</CardTitle>
          <CardDescription>
            This instance has not been provisioned with a vendor name yet. Run the setup wizard to register an identity
            on the Cinatra extension registry.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link href="/setup/name">Set up instance name</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  const isFrozen = identity.firstPublishedAt !== null;
  const frozenAt = identity.firstPublishedAt ? new Date(identity.firstPublishedAt) : null;
  const frozenDateLabel =
    frozenAt && !Number.isNaN(frozenAt.getTime()) ? frozenAt.toLocaleDateString() : "unknown date";

  let publishedPackages: Array<{ packageName: string; packageVersion: string }> = [];
  if (isFrozen) {
    const config = await loadVerdaccioConfigForReads().catch(() => null);
    if (config) {
      // Pass the canonical viewer scope so an approved vendor's same-scope
      // private packages are still listed under "Published under @<scope>".
      const viewerScope = getEffectiveViewerScope(identity);
      publishedPackages = (await listAgentPackages({ limit: 100, viewerScope }, config).catch(() => [])) as Array<{
        packageName: string;
        packageVersion: string;
      }>;
    }
  }

  const scopePrefix = "@" + identity.instanceNamespace + "/";
  const scopedPackages = publishedPackages.filter((p) => p.packageName.startsWith(scopePrefix));
  const isMarketplaceManaged = isMarketplaceManagedInstance();

  return (
    // `key` forces a full remount when the server-read namespace changes —
    // e.g. right after a successful rename (cinatra#2387). Next.js server
    // action redirects are a SOFT navigation that keeps this client
    // component's instance alive, and NamespaceValidationProvider seeds its
    // internal state from `initialValue` only via useState's one-time
    // initializer, so without this key a fresh identity.instanceNamespace
    // prop would silently NOT reach the already-mounted namespace input —
    // the badge/toast/published-packages sections would show the new state
    // while the input kept showing the pre-rename value until a hard reload.
    <NamespaceValidationProvider key={identity.instanceNamespace} initialValue={identity.instanceNamespace}>
      <ReconciliationMount />
      {/* Codes-only flash island (cinatra#357 → toast migration): the edit/rename
          actions redirect back with ?error=<code> / ?saved=1; the island maps
          each to a STATIC message (./instance-flash) and toasts it. */}
      <Suspense fallback={null}>
        <SearchParamToast toasts={INSTANCE_FLASH_TOASTS} />
      </Suspense>
      <div className="grid gap-6 md:grid-cols-2">
        <Card className="border-line bg-surface backdrop-blur-none">
          <CardHeader>
            <div>
              <CardTitle>Name your Cinatra instance</CardTitle>
              <CardDescription className="mt-2 max-w-2xl leading-6">
                Define how this Cinatra instance is identified. Its display name is shown in
                user-facing places, while its namespace is used in technical references.{" "}
                {getNetworkParticipationCopy(isMarketplaceManaged)}
              </CardDescription>
            </div>
            <CardAction>
              {isFrozen ? (
                <Badge variant="secondary">Frozen — first published {frozenDateLabel}</Badge>
              ) : (
                <Badge variant="secondary">Editable</Badge>
              )}
            </CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <StatusAlert tone="info">
              <AlertDescription>{getNamespaceMutabilityCopy(isMarketplaceManaged)}</AlertDescription>
            </StatusAlert>
            {isFrozen ? (
              <>
                <form action={editVendorAction} className="grid gap-4">
                  <Field>
                    <FieldLabel>Instance display name</FieldLabel>
                    <Input
                      name="instanceDisplayName"
                      required
                      minLength={1}
                      maxLength={120}
                      autoComplete="off"
                      defaultValue={identity.instanceDisplayName ?? ""}
                      placeholder="e.g. ACME Group"
                    />
                    <span className="text-xs font-normal text-muted-foreground">
                      Human-readable name shown wherever this Cinatra instance is referenced.
                    </span>
                  </Field>
                  <div className="flex justify-end">
                    <Button type="submit">Save</Button>
                  </div>
                </form>
                <Field>
                  <FieldLabel>Instance namespace</FieldLabel>
                  <span className="rounded-control border border-line bg-surface-muted px-3 py-2 text-sm text-foreground">
                    {identity.instanceNamespace}
                  </span>
                  <span className="text-xs font-normal text-muted-foreground">
                    Machine-readable name used to uniquely identify this instance. Fixed since your
                    first published extension ({frozenDateLabel}) — use Rename below to change it.
                  </span>
                  {/* The rename escape the copy above and getNamespaceMutabilityCopy both
                      reference — previously implemented but never mounted (cinatra#2387).
                      renameInstanceNamespaceAction itself refuses on a marketplace-managed
                      instance (the existing "marketplace-rename-unsupported" flash code), so
                      this stays mounted unconditionally rather than duplicating that gate here. */}
                  <RenameConfirmation
                    currentInstanceNamespace={identity.instanceNamespace}
                    renameAction={renameInstanceNamespaceAction}
                  />
                </Field>
              </>
            ) : (
              <form action={editVendorAction} className="grid gap-4">
                <Field>
                  <FieldLabel>Instance display name</FieldLabel>
                  <Input
                    name="instanceDisplayName"
                    required
                    minLength={1}
                    maxLength={120}
                    autoComplete="off"
                    defaultValue={identity.instanceDisplayName ?? ""}
                    placeholder="e.g. ACME Group"
                  />
                  <span className="text-xs font-normal text-muted-foreground">
                    Human-readable name shown wherever this Cinatra instance is referenced.
                  </span>
                </Field>
                <Field>
                  <FieldLabel>Instance namespace</FieldLabel>
                  <InstanceNamespaceInput defaultValue={identity.instanceNamespace} />
                  <span className="text-xs font-normal text-muted-foreground">
                    Machine-readable name used to uniquely identify this instance.
                  </span>
                </Field>
                <div className="flex justify-end">
                  <InstanceSaveButton />
                </div>
              </form>
            )}
          </CardContent>
        </Card>
      </div>

      {isFrozen && scopedPackages.length > 0 ? (
        <Card className="border-line bg-surface backdrop-blur-none">
          <CardHeader>
            <CardTitle>Published under @{identity.instanceNamespace}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="text-sm text-muted-foreground [&>li+li]:mt-2">
              {scopedPackages.map((pkg) => (
                <li key={pkg.packageName}>
                  {pkg.packageName} @ {pkg.packageVersion}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </NamespaceValidationProvider>
  );
}

async function RegistriesTabContent({
  params: _params,
  defaultContactEmail: _defaultContactEmail,
}: {
  params: SearchParams;
  defaultContactEmail: string | null;
}) {
  const identity = readInstanceIdentity();

  if (!identity || !identity.instanceNamespace) {
    // Called directly (not `<InstanceSetupRequiredCard />`) so its own
    // element tree is inline here rather than hidden behind an unexpanded
    // component boundary — same reasoning as the `await InstanceTabContent()`
    // call above for the async tab content.
    return InstanceSetupRequiredCard();
  }

  // Catalog count surfaced in the connection card — best-effort fetch so a
  // Verdaccio outage degrades to "0" rather than hard-failing the tab.
  const verdaccioConfig = await loadVerdaccioConfigForReads().catch(() => null);
  const catalogPackages = verdaccioConfig
    ? await listExtensionPackages({ limit: 500 }, verdaccioConfig).catch(() => [])
    : [];
  const catalogCount = catalogPackages.length;

  // Canonical ToS for the apply-form. TODO(marketplace-terms-fetch): swap to a
  // server-validated `marketplace_terms_get` MCP wrapper once it lands so the
  // version/digest reflect the marketplace canonical copy, not the operator-
  // supplied env fallback used here.
  const termsAcceptance = getMarketplaceTermsAcceptance();

  const vendorState = identity.vendorState;
  const showBecomeAVendor =
    vendorState === undefined || vendorState === "none" || vendorState === "rejected";
  // Gate the apply form on an unwired instance: with no marketplace bearer the
  // apply call to cm can only fail (Unauthorized), and the persist-first marker
  // would strand as a false "applied" with no recovery (cinatra#434). Mirror the
  // publish card's unwired handling instead of presenting a doomed apply path.
  // Only resolve credentials when the apply form would actually be shown:
  // hasConsumerOrVendorMarketplaceToken rethrows non-credential (e.g. crypto)
  // failures, so calling it for applied/approved states could hard-fail the
  // whole registries tab over a token we never read here.
  const marketplaceWired = showBecomeAVendor
    ? hasConsumerOrVendorMarketplaceToken(identity)
    : false;

  return (
    <div className="flex flex-col gap-6">
      {/* Codes-only flash island: the vendor-application, marketplace-publish and
          network settings actions redirect here with their outcome codes — which
          nothing rendered before (the 3 orphaned flash groups). The island maps
          each code to a STATIC message (./registries-flash) and toasts it. */}
      <Suspense fallback={null}>
        <SearchParamToast toasts={REGISTRIES_FLASH_TOASTS} />
      </Suspense>
      <MarketplaceConnectionCard identity={connectionCardIdentity(identity)} catalogCount={catalogCount} />
      {showBecomeAVendor ? (
        marketplaceWired ? (
          <BecomeAVendorCard
            identity={vendorCardIdentity(identity)}
            termsVersion={termsAcceptance.termsVersion}
            termsDigest={termsAcceptance.termsDigest}
            termsUrl={termsAcceptance.termsUrl}
            priorRejectionReason={null}
          />
        ) : (
          <Card className="border-line bg-surface backdrop-blur-none">
            <CardHeader>
              <CardTitle>Become a vendor</CardTitle>
              <CardDescription>
                The marketplace is not yet wired on this instance. An operator must set{" "}
                <code className="font-mono">MARKETPLACE_INSTANCE_TOKEN</code> (the bearer issued for
                this instance&rsquo;s marketplace account) before you can apply as a vendor.
              </CardDescription>
            </CardHeader>
          </Card>
        )
      ) : null}
      {vendorState === "applied" ? <VendorApplicationStatusCard identity={statusCardIdentity(identity)} /> : null}
      {vendorState === "approved" ? <MarketplacePublishCard /> : null}
    </div>
  );
}

