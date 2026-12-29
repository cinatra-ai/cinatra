export function pickLegacyResumeText(payload: Record<string, unknown>): string {
  const ur = typeof payload.userResponse === "string" ? payload.userResponse : "";
  if (ur.trim().length > 0) return ur;
  const an = typeof payload.approvalNote === "string" ? payload.approvalNote : "";
  if (an.trim().length > 0) return an.trim();
  return "[Approved by operator]";
}
