"use server";

// The host's connector setup-page actions (mcp-server-connector, cinatra#612;
// twenty-connector, twenty-connector#39), published through the capability
// registry (src/lib/register-host-connector-services.ts). The connectors call
// them in process, from server actions of their own. Do not bind one of these
// into a form: the registry is filled at boot, where the compiler adds no
// server-reference marker, and React refuses such a function in a form.
//
// WHY NOT top-level re-exports of `@/app/campaigns/actions`: that "use server"
// module carries a heavy nango/wordpress/llm edge graph. This module is
// imported STATICALLY by the boot-path registry binder, so a static edge to the
// actions module would drag that graph onto the synchronous boot path and into
// every unit test whose module graph reaches the binder. Each wrapper below
// therefore lazy-imports the implementation on FIRST INVOCATION.
//
// The underlying actions own the FULL authorization boundary (platform-admin
// gate, URL guard, live key probe, Nango import, row writes, redirects) —
// these wrappers add NO behavior and MUST stay logic-free.

/** Add-form create/upsert for the "MCP Servers" connector setup page
 * (cinatra#612). */
export async function createExternalMcpServerAction(
  formData: FormData,
): Promise<void> {
  const { createExternalMcpServerAction: impl } = await import(
    "@/app/campaigns/actions"
  );
  await impl(formData);
}

/** Per-row delete for the "MCP Servers" connector setup page (cinatra#612). */
export async function deleteExternalMcpServerAction(
  formData: FormData,
): Promise<void> {
  const { deleteExternalMcpServerAction: impl } = await import(
    "@/app/campaigns/actions"
  );
  await impl(formData);
}

/** Connect-form save for the Twenty CRM connector setup page
 * (twenty-connector#39). */
export async function saveTwentyConnectionAction(
  formData: FormData,
): Promise<void> {
  const { saveTwentyConnectionAction: impl } = await import(
    "@/app/campaigns/actions"
  );
  await impl(formData);
}

/** Disconnect for the Twenty CRM connector setup page
 * (twenty-connector#39). */
export async function disconnectTwentyConnectionAction(
  formData: FormData,
): Promise<void> {
  const { disconnectTwentyConnectionAction: impl } = await import(
    "@/app/campaigns/actions"
  );
  await impl(formData);
}
