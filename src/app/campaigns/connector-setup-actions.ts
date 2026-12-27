"use server";

// Connectors call these published functions in-process from their own "use server" actions.
// Lazy imports keep the campaign actions and their dependencies off the boot path.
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
