import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { renderAPIPluginPage } from "@/app/plugins-registry";
import { requireAdminSession } from "@/lib/auth-session";
import { getConnectorSetupHref } from "@/lib/connectors-registry.server";

export const metadata: Metadata = { title: "LLM Setup" };

type SettingsAPIPluginRoutePageProps = {
  params: Promise<{ apiSlug: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

function buildRedirectTarget(pathname: string, paramsObject: Record<string, string | string[] | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(paramsObject)) {
    if (Array.isArray(value)) {
      value.forEach((entry) => params.append(key, entry));
    } else if (value !== undefined) {
      params.set(key, value);
    }
  }
  return `${pathname}${params.toString() ? `?${params.toString()}` : ""}`;
}

export default async function SettingsAPIPluginRoutePage({ params, searchParams }: SettingsAPIPluginRoutePageProps) {
  // Platform-admin only (cinatra#2700, epic #2699). The gate runs BEFORE the
  // slug dispatch below so a non-admin is refused here rather than at the
  // redirect target — including for `initial-setup`, whose target `/setup/model`
  // lives outside `/configuration` and keeps its own rules.
  await requireAdminSession();
  const { apiSlug } = await params;
  const resolvedSearchParams = await (searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>));

  if (apiSlug === "initial-setup") {
    redirect(buildRedirectTarget("/setup/model", resolvedSearchParams));
  }

  if (apiSlug === "openai-skills") {
    // The OpenAI connector's setup page owns the local-shell policy.
    const href = getConnectorSetupHref("openai-connector");
    if (!href) notFound();
    redirect(href);
  }

  return await renderAPIPluginPage(apiSlug, { searchParams });
}
