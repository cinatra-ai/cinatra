"use client";

// The question both tabs of the Upload Extension screen ask when the supplied
// package is another version of an installed extension (cinatra#5567). The server
// asks it, after Install now; the answer goes back with the version and the
// digest the person was shown. One shared confirm dialog, no look of its own.

import { useState, useTransition } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { toast } from "@/lib/cinatra-toast";
import type { ExtensionScopedInstallAction } from "@cinatra-ai/extensions/screens/extension-install-scope-panel";
import type { SuppliedInstallResult } from "./supplied-install-actions";

type AccessTarget = Parameters<ExtensionScopedInstallAction>[0]["accessTarget"];
type Replace = { installedVersion: string; contentDigest: string };
type Question = Replace & { uploadedVersion: string; accessTarget: AccessTarget };

/**
 * One install of the supplied package as both tabs run it: the call, the
 * question when the server asks one, the toasts, and the place to go next.
 */
export function useSuppliedInstall(input: {
  kind: string;
  packageName: string;
  /** Calls the tab's own server action; null when there is nothing to install. */
  install: (
    accessTarget: AccessTarget,
    replace: Replace | undefined,
  ) => Promise<SuppliedInstallResult | null>;
  onInstalled: (href: string) => void;
}) {
  const [question, setQuestion] = useState<Question | null>(null);
  const [pending, startTransition] = useTransition();

  const run = async (accessTarget: AccessTarget, replace?: Replace) => {
    const result = await input.install(accessTarget, replace);
    if (!result) return;
    if (!result.ok && result.stage === "replace") {
      setQuestion({ ...result.question, accessTarget });
      return;
    }
    setQuestion(null);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    for (const warning of result.warnings ?? []) toast.warning(warning);
    const next = result.observable.label.toLowerCase();
    toast.success(
      result.replacedVersion
        ? `Replaced ${result.packageName} ${result.replacedVersion} with ${result.version} — ${next}`
        : `Installed ${result.packageName} ${result.version} — ${next}`,
    );
    input.onInstalled(result.observable.href);
  };

  const confirm = () => {
    if (!question) return;
    const { accessTarget, installedVersion, contentDigest } = question;
    startTransition(async () => {
      try {
        await run(accessTarget, { installedVersion, contentDigest });
      } catch {
        // The answer was lost on the way, so what happened is not known here.
        setQuestion(null);
        toast.error(
          `Replacing ${input.packageName} could not be confirmed. Check its version in installed extensions.`,
        );
      }
    });
  };

  // Only an agent has runs.
  const kept =
    input.kind === "agent"
      ? "Who can use it, its settings and its runs stay as they are."
      : "Who can use it and its settings stay as they are.";

  const dialog = (
    <AlertDialog
      open={question !== null}
      onOpenChange={(open) => {
        if (!open && !pending) setQuestion(null);
      }}
    >
      {question ? (
        <AlertDialogContent data-testid="upload-replace-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Replace version {question.installedVersion} with {question.uploadedVersion}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {input.packageName} {question.installedVersion} is installed. {kept} If{" "}
              {question.uploadedVersion} cannot be installed, {question.installedVersion} stays
              installed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                confirm();
              }}
            >
              {pending ? "Replacing…" : "Replace"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      ) : null}
    </AlertDialog>
  );

  const installAction: ExtensionScopedInstallAction = ({ accessTarget }) => run(accessTarget);
  return { installAction, dialog };
}
