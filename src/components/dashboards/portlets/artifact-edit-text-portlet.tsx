"use client";

// artifact-edit-text portlet. Inline markdown edit via the canonical
// ref-swap: the action authors a NEW artifact then swaps the parent object's
// configured field (and the optional revision field) to it through the generic
// object update. The new content is the ONLY trusted client input;
// extension/MIME are derived server-side from the gated parent object.
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/lib/cinatra-toast";
import { editArtifactTextAction } from "@/lib/dashboards/portlet-actions";
import type { PortletComponentProps } from "./types";

export function ArtifactEditTextPortlet({ config, inputs }: PortletComponentProps) {
  const parentObjectField = typeof config.parentObjectField === "string" ? config.parentObjectField : "";
  const parentRevisionField =
    typeof config.parentRevisionField === "string" ? config.parentRevisionField : undefined;
  const refSwapPrimitive = typeof config.refSwapPrimitive === "string" ? config.refSwapPrimitive : undefined;
  const parentObjectId = typeof inputs.parentObjectId === "string" ? inputs.parentObjectId : null;

  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [pending, start] = useTransition();

  if (!parentObjectField) {
    return <p className="text-sm text-muted-foreground">Misconfigured: missing parentObjectField.</p>;
  }
  if (!parentObjectId) {
    return <p className="text-sm text-muted-foreground">Select an item to edit its content.</p>;
  }

  function handleSave() {
    start(async () => {
      const res = await editArtifactTextAction({
        parentObjectId: parentObjectId!,
        parentObjectField,
        ...(parentRevisionField ? { parentRevisionField } : {}),
        ...(refSwapPrimitive ? { refSwapPrimitive } : {}),
        title,
        content,
      });
      if (!res.ok) {
        toast.error(res.message);
        return;
      }
      toast.success("Saved.");
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" aria-label="Artifact title" />
      <Textarea
        value={content}
        onChange={(e) => setContent(e.target.value)}
        rows={8}
        placeholder="Content (markdown)…"
        aria-label="Artifact content"
        className="text-sm"
      />
      <div className="flex items-center justify-between gap-3">
        <Button type="button" onClick={handleSave} disabled={pending || !content.trim()}>
          {pending ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}
