import type { ReactNode } from "react";
import { notFound, redirect } from "next/navigation";

export type APIPluginPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

type APIPluginPageComponent = (props: APIPluginPageProps) => ReactNode | Promise<ReactNode>;

export async function getAPIPluginPage(slug: string): Promise<APIPluginPageComponent | null> {
  const redirectToConnectorSetup = async (connectorSlug: string) => {
    const { getConnectorSetupHref } = await import("@/lib/connectors-registry.server");
    const href = getConnectorSetupHref(connectorSlug);
    return async () => {
      if (!href) notFound();
      redirect(href);
    };
  };

  switch (slug) {
    case "gmail":
      // The Email page (src/app/connectors/email/page.tsx) links here through the
      // provider's settingsHref. The Google OAuth client credentials are owned by
      // the google-oauth-connector, so the address leads to its setup page. The
      // generic connector route applies the connector policy there.
      return redirectToConnectorSetup("google-oauth-connector");
    default:
      return null;
  }
}

export async function renderAPIPluginPage(slug: string, props: APIPluginPageProps) {
  const Page = await getAPIPluginPage(slug);

  if (!Page) {
    notFound();
  }

  return <Page {...props} />;
}

export async function getAgentPluginScreens(agentId: string) {
  // Dynamic fallback to agent-builder compiled templates, keyed by slug.
  // Visibility is enforced inside readAgentTemplateBySlug: the caller passes the actor.
  const { readAgentTemplateBySlug } = await import("@cinatra-ai/agents");
  const { getAuthSession } = await import("@/lib/auth-session");
  const session = await getAuthSession();
  const template = await readAgentTemplateBySlug(agentId, {
    actorUserId: session?.user?.id ?? null,
    includeNonPublished: true,
  });
  if (!template) return null;
  const screens = (await import("@cinatra-ai/agents/screens")).agentPluginScreens;
  // Marker so consumers can detect dynamic-template screens without a hardcoded allowlist.
  return Object.assign({}, screens, { __isDynamicBuilderScreens: true as const });
}

// Package-name-based screen lookup for /agents/{vendor}/{packageName}/... routes.
// Accepts the full scoped package name (e.g. "@cinatra-ai/email-outreach-agent") and looks up
// the installed agent template by package_name, then returns agentPluginScreens from agent-builder.
export async function getAgentPluginScreensByPackageName(packageName: string) {
  const { readAgentTemplateBySlug } = await import("@cinatra-ai/agents");
  const { getAuthSession } = await import("@/lib/auth-session");
  const session = await getAuthSession();
  // Strip leading '@' and pass vendor/name; readAgentTemplateBySlug detects '/'
  // and prepends '@' for the package_name DB lookup.
  const slugArg = packageName.startsWith("@") ? packageName.slice(1) : packageName;
  const template = await readAgentTemplateBySlug(slugArg, {
    actorUserId: session?.user?.id ?? null,
    includeNonPublished: true,
  });
  if (!template) return null;
  const screens = (await import("@cinatra-ai/agents/screens")).agentPluginScreens;
  return Object.assign({}, screens, { __isDynamicBuilderScreens: true as const });
}

// Route resolver fallback: PURE DB READ. When no local template matches the
// packageName, look up `agent_templates` by the composite
// (connector_slug, remote_agent_id) key. If a row exists for an external
// template persisted by the dispatch-time upsert, return screens. Otherwise
// return null so the caller can notFound().
//
// This resolver NEVER fetches external agent cards and NEVER mutates the
// database. Discovery of new external agents happens at dispatch time through
// the external branch of sendAgentBuilderMessage, or via an explicit admin
// sync flow.
//
// Arg shape: `agentId` = "{vendor}/{packageName}" (no leading '@').
export async function resolveAgentScreensWithA2AFallback(agentId: string) {
  // Primary path for internal templates.
  const screens = await getAgentPluginScreensByPackageName(`@${agentId}`);
  if (screens) return screens;

  // Fallback — composite-key lookup in agent_templates.
  const parts = agentId.split("/");
  if (parts.length !== 2) return null;
  const [connectorSlug, remoteAgentId] = parts;
  if (!connectorSlug || !remoteAgentId) return null;

  const { readAgentTemplateByConnectorAndRemoteId } = await import("@cinatra-ai/agents");
  const template = await readAgentTemplateByConnectorAndRemoteId(connectorSlug, remoteAgentId);
  if (!template) return null; // No persisted row → 404 (caller handles)

  // Row exists → resolve screens by the template's stored packageName. The
  // template is persisted by sendAgentBuilderMessage's external branch at
  // first-dispatch time.
  if (!template.packageName) return null;
  return getAgentPluginScreensByPackageName(template.packageName);
}

export async function requireAgentPluginScreens(agentId: string) {
  const screens = await getAgentPluginScreens(agentId);
  if (!screens) {
    notFound();
  }
  return screens;
}

export async function getSkillsPluginPages() {
  return (await import("@cinatra-ai/skills/pages")).skillsPluginPages;
}

export async function requireSkillsPluginPages() {
  const pages = await getSkillsPluginPages();
  if (!pages) {
    notFound();
  }
  return pages;
}
