"use client";

import { useRef, useState, useTransition } from "react";
import { LinkIcon } from "lucide-react";
import { TailscaleLogo } from "@/components/tailscale-logo";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/cinatra-toast";
import { CardContent, CardFooter } from "@/components/ui/card";
import { Command, CommandItem, CommandList } from "@/components/ui/command";
import { Field, FieldDescription, FieldError } from "@/components/ui/field";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverDescription,
} from "@/components/ui/popover";
import { setMcpPublicBaseUrlAction } from "./actions";
import { selectFunnelPreviewNotice } from "./funnel-preview-notice";

type Props = {
  initialUrl: string;
  /** True when the Tailscale connector is configured. Drives the flyout. */
  tailscaleConnected: boolean;
  /**
   * The Tailscale-provisioned Funnel URL, when one already exists in the
   * DB. `null` when Tailscale is connected but no Funnel URL has been
   * provisioned yet.
   */
  tailscaleUrl: string | null;
  /**
   * Connector-reported reason code for a MISSING Funnel URL preview, or
   * `null` when none was reported (cinatra#2534). Drives which explanation
   * the flyout shows instead of the old one-size-fits-all sentence.
   */
  tailscaleUrlReason?: string | null;
};

export function PublicBaseUrlForm({
  initialUrl,
  tailscaleConnected,
  tailscaleUrl,
  tailscaleUrlReason = null,
}: Props) {
  const [url, setUrl] = useState(initialUrl);
  const [savedUrl, setSavedUrl] = useState(initialUrl);
  const [isPending, startTransition] = useTransition();
  const [flyoutOpen, setFlyoutOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const trimmed = url.trim();
  // Origin-only: protocol + host (with optional :port). No path / query / fragment.
  const valid =
    trimmed.length === 0 ||
    /^https?:\/\/[a-z0-9.\-]+(?::\d+)?\/?$/i.test(trimmed);
  const dirty = trimmed !== savedUrl.trim();

  function handleSave() {
    startTransition(async () => {
      const result = await setMcpPublicBaseUrlAction({ url: trimmed.length > 0 ? trimmed : null });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setSavedUrl(trimmed);
      // The OAuth audience allowlist is derived once at startup (see
      // ./actions.ts), so "saved" is NOT "in effect" for external MCP clients —
      // in either direction. Say so at the moment of the save: a silent success
      // invites reading the resulting token rejection as a broken tunnel, and a
      // clear as a revocation.
      toast.success("Public base URL saved. Restart the app — until then the OAuth audience allowlist still reflects the previous URL.");
    });
  }

  function pickTailscale() {
    if (tailscaleUrl) {
      setUrl(tailscaleUrl);
      setFlyoutOpen(false);
    }
  }

  const showFlyout = flyoutOpen && tailscaleConnected;
  // `null` whenever a preview exists — the flyout renders the pickable option
  // in that case and the notice has nothing to say (cinatra#2534).
  const previewNotice = selectFunnelPreviewNotice({
    funnelUrlPreview: tailscaleUrl,
    reason: tailscaleUrlReason,
  });

  return (
    <>
      <CardContent className="flex flex-col gap-4">
        <Field>
          {/* No visible FieldLabel — the CardTitle already heads this card;
              aria-label keeps the input accessibly named. */}
          <Popover open={showFlyout} onOpenChange={setFlyoutOpen}>
            <PopoverAnchor asChild>
              <div ref={containerRef} className="max-w-xl">
                <InputGroup>
                  <InputGroupAddon>
                    <LinkIcon aria-hidden="true" />
                  </InputGroupAddon>
                  <InputGroupInput
                    id="publicBaseUrl"
                    name="publicBaseUrl"
                    type="text"
                    aria-label="Public base URL"
                    placeholder="https://my-host.example.com"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    onFocus={() => setFlyoutOpen(true)}
                    spellCheck={false}
                    autoComplete="off"
                  />
                </InputGroup>
              </div>
            </PopoverAnchor>
            <PopoverContent
              align="start"
              className="w-[var(--radix-popover-trigger-width)] p-1"
              // The field keeps the focus: the person types while the list shows.
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              // A press on the field itself is not a press outside the list.
              onInteractOutside={(e) => {
                if (containerRef.current?.contains(e.target as Node)) e.preventDefault();
              }}
            >
              {tailscaleUrl ? (
                <Command shouldFilter={false}>
                  <CommandList>
                    <CommandItem
                      value={tailscaleUrl}
                      // The press must not take the focus from the field.
                      onMouseDown={(e) => e.preventDefault()}
                      onSelect={pickTailscale}
                    >
                      <TailscaleLogo className="text-muted-foreground" />
                      <span className="font-mono text-xs">
                        <span className="font-semibold text-muted-foreground">TAILSCALE: </span>
                        <span className="break-all">{tailscaleUrl}</span>
                      </span>
                    </CommandItem>
                  </CommandList>
                </Command>
              ) : (
                <PopoverDescription
                  className="flex items-start gap-2 px-2 py-1.5 text-xs"
                  data-funnel-preview-state={previewNotice?.state}
                >
                  <TailscaleLogo className="mt-0.5 size-4 shrink-0" />
                  <span>
                    <span className="font-semibold">TAILSCALE: </span>
                    {previewNotice?.message}
                  </span>
                </PopoverDescription>
              )}
            </PopoverContent>
          </Popover>
          <FieldDescription>
            Must start with https:// (or http:// for local proxies) and
            point at this dev server. Leave empty to disable external
            reachability.
            {/* Only promise a pick when there IS one — with no preview the
                flyout explains why instead (cinatra#2534). */}
            {tailscaleConnected && tailscaleUrl
              ? " Click the field to pick the Tailscale Funnel URL."
              : null}
          </FieldDescription>
        </Field>

        {!valid && (
          <FieldError>
            URL must be origin-only — protocol + host (no path, query, or fragment).
            Example: <code>https://my-host.example.com</code>.
          </FieldError>
        )}
      </CardContent>

      <CardFooter>
        <Button
          type="button"
          onClick={handleSave}
          disabled={!dirty || !valid || isPending}
        >
          {isPending ? "Saving…" : "Save"}
        </Button>
      </CardFooter>
    </>
  );
}
