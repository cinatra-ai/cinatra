"use client";

// next-themes renders an inline <script> to prevent theme flicker. React 19
// warns about script tags inside client components; the warning is a false
// positive — the script runs correctly during SSR. Guard with typeof window so
// this only patches the browser console, not the server's Node.js console
// (which Next.js 16.2+ relays to the browser overlay via browserToTerminal).
if (typeof window !== "undefined" && process.env.NODE_ENV === "development") {
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("Encountered a script tag")) return;
    orig.apply(console, args);
  };
}

import { Fragment, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "@/lib/cinatra-toast";
import { UndoToastHost } from "@/components/data-safety/undo-toast";
import { ThemeProvider } from "next-themes";
import { MODE_THEME_PROVIDER_PROPS } from "@/lib/mode";
import { useMode } from "@cinatra-ai/sdk-ui/use-mode";
import { AuthUIProvider } from "@daveyplate/better-auth-ui";
import { ImpersonationBanner } from "@cinatra-ai/permissions";
import { authClient } from "@/lib/auth-client";
import { ConnectWindowProvider } from "@cinatra-ai/sdk-ui/connect-window";
import { openConnectWindow } from "@/lib/connect-window";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SearchProvider } from "@/context/search-provider";
import type { SignInMethodId } from "@/lib/sign-in-clients";
import { FieldRendererInit } from "./field-renderer-init";

export function Providers({
  children,
  signInMethods,
  signUpEnabled = true,
}: {
  children: ReactNode;
  /** The sign-in methods a connector supplies a client for. */
  signInMethods: SignInMethodId[];
  // D7: when registration is closed (and the instance is past bootstrap), the
  // root AuthUIProvider receives signUp={false}, which hides the "Sign up"
  // footer link on /sign-in and suppresses the sign-up view across better-auth-ui.
  // The authoritative gate remains the auth.ts user.create.before hook (D1/D2);
  // this is advisory UI only. Defaults to true (open) so an undefined prop never
  // accidentally hides sign-up.
  signUpEnabled?: boolean;
}) {
  const router = useRouter();
  // The toaster follows the MODE (cinatra#4727): the resolved "light" or
  // "dark" that the document root declares. The toast library knows these two
  // names and "system" only, and the mode is resolved already.
  const mode = useMode();
  // The embedded conversation stands in a frame on a customer's site. The
  // command menu and the impersonation banner lead to app pages, so neither is
  // mounted there (cinatra#6985).
  const inCustomerFrame = usePathname() === "/embed/assistant";
  const PageSearch = inCustomerFrame ? Fragment : SearchProvider;

  return (
    // Mode and theme are two axes (cinatra#4727): next-themes owns the MODE only
    // and writes it as `data-mode` on the root; the theme pack is `data-theme`,
    // set by the layout (cinatra#4728). No class on the root follows the mode
    // any more: the token blocks and the structural rules read the attributes.
    <ThemeProvider {...MODE_THEME_PROVIDER_PROPS} disableTransitionOnChange>
    <FieldRendererInit />
    <TooltipProvider delayDuration={200}>
    <ConnectWindowProvider open={openConnectWindow}>
    <PageSearch>
    <AuthUIProvider
      authClient={authClient}
      changeEmail
      signUp={signUpEnabled ? undefined : false}
      credentials={{
        confirmPassword: true,
        forgotPassword: true,
        passwordValidation: {
          minLength: 7,
        },
        username: true,
        usernameRequired: true,
      }}
      twoFactor={["totp"]}
      social={signInMethods.length > 0 ? { providers: signInMethods } : undefined}
      account={{ basePath: "/accounts", fields: ["name"] }}
      organization={{
        basePath: "/configuration/workspace",
        pathMode: "default",
      }}
      toast={({ variant, message }) => {
        if (!message) return;
        if (variant === "error") toast.error(message);
        else if (variant === "success") toast.success(message);
        else if (variant === "warning") toast.warning(message);
        else toast(message);
      }}
      navigate={(href) => router.push(href)}
      replace={(href) => router.replace(href)}
      onSessionChange={() => {
        router.refresh();
      }}
      Link={({ href, ...props }) => (
        <Link href={href === "/configuration/workspace/settings" ? "/configuration/workspace" : href} {...props} />
      )}
    >
      {inCustomerFrame ? null : <ImpersonationBanner />}
      {children}
      {/* The toaster is the stock component. The toast wrapper
          (packages/sdk-ui/src/toast.ts) makes Copy and Close, and a rule in
          src/app/globals.css puts the Close control into the row of the toast. */}
      <Toaster theme={mode} position="top-right" closeButton duration={8000} />
      {/* app-shell host so the data-safety "Saved … [Undo]" toast is
          available app-wide. */}
      <UndoToastHost />
    </AuthUIProvider>
    </PageSearch>
    </ConnectWindowProvider>
    </TooltipProvider>
    </ThemeProvider>
  );
}
