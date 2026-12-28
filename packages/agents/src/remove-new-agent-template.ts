import { deleteAgentTemplate, updateAgentTemplate } from "./store";

/**
 * Take back an agent template that a failed install has just created. There was
 * no agent before, so its row goes, with its version. What the next install
 * would keep or act on is cleared first, for a row that a run already uses and
 * the database therefore keeps (cinatra#4264 A1b, cinatra#7661).
 *
 * Best-effort like the rest of the rollback: it never throws, so the caller
 * reports the error of the install.
 */
export async function removeNewAgentTemplate(templateId: string): Promise<void> {
  for (const step of [
    () => updateAgentTemplate(templateId, { lifecycleConfig: null, installedFor: null }),
    () => deleteAgentTemplate(templateId),
  ]) {
    try {
      await step();
    } catch (err) {
      console.warn(`[agent-install] could not take back the new template '${templateId}':`, err);
    }
  }
}
