import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireAdminSession } from "@/lib/auth-session";

export const metadata: Metadata = { title: "Apps" };

type SettingsAppRedirectPageProps = {
  params: Promise<{ apiSlug: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * The old `/configuration/apps/<slug>` addresses, for every slug alike: the same
 * slug under `/configuration/llm` decides where it leads, or answers not found.
 */
export default async function SettingsAppRedirectPage({ params, searchParams }: SettingsAppRedirectPageProps) {
  // Platform-admin only (cinatra#2700, epic #2699): a `/configuration` redirect
  // shim is a route of its own, so it carries the gate rather than leaning on
  // the destination's.
  await requireAdminSession();
  const { apiSlug } = await params;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries((await searchParams) ?? {})) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (entry !== undefined) query.append(key, entry);
    }
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  redirect(`/configuration/llm/${encodeURIComponent(apiSlug)}${suffix}`);
}
