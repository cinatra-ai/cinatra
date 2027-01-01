"use server";

// The server actions of the Upload Extension screen. Each one checks its caller
// itself, in supplied-install-actions.ts. The File tab's install is not among
// them: it is the route /api/extensions/upload (cinatra#7230).

import * as road from "./supplied-install-actions";

export async function readSuppliedUploadConsentPromptAction(
  input: Parameters<typeof road.readSuppliedUploadConsentPromptAction>[0],
) {
  return road.readSuppliedUploadConsentPromptAction(input);
}

export async function previewSuppliedRepositoryAction(
  input: Parameters<typeof road.previewSuppliedRepositoryAction>[0],
) {
  return road.previewSuppliedRepositoryAction(input);
}

export async function installSuppliedRepositoryAction(
  input: Parameters<typeof road.installSuppliedRepositoryAction>[0],
) {
  return road.installSuppliedRepositoryAction(input);
}
