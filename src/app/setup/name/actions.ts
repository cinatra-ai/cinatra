// -----------------------------------------------------------------------------
// saveInstanceIdentityAction validates both the instance display name and the
// namespace, provisions the Verdaccio npm user, encrypts credentials, persists
// via writeInstanceIdentity, and redirects to /setup.
//
// Key behavior:
//   - validates instanceDisplayName (required, 1–120 chars)
//   - validates instanceNamespace using the shared namespace policy
//   - persists both fields to the JSONB blob
//   - redirects to /setup/name?error=... on failure
//   - CINATRA_ENCRYPTION_KEY missing → redirects to /setup/key first
// -----------------------------------------------------------------------------

"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { randomBytes } from "node:crypto";

import { requireAdminSession } from "@/lib/auth-session";
import { validateInstanceNamespace } from "@/lib/instance-namespace";
import { getApprovedInstanceNamespaces } from "@/lib/instance-namespace/approved-list";
import {
  buildFreshInstanceIdentityDurableFields,
  readInstanceIdentity,
  writeInstanceIdentity,
} from "@/lib/instance-identity-store";
// Cache invalidation lives in a separate module to keep side effects isolated.
// (The setup-wizard completion cache is gone — S3 cinatra#2388 re-derives
// completion freshly on every read, so there is nothing to invalidate here.)
import { invalidateInstanceIdentityCache } from "@/lib/instance-identity-cache";
// The deferred-mode PERSISTENCE PATH lives in its own module so a non-browser
// caller (the development instance-provisioning command) can reach the SAME
// writer instead of growing a second one. A "use server" module may only export
// async functions, so a shared helper cannot live here and stay importable --
// the same reason `./registry-url` was extracted.
import { persistDeferredInstanceIdentity } from "@/lib/instance-identity-deferred-write";
import { instanceDisplayNameSchema } from "@/lib/instance-identity-display-name";
import { encryptSecret } from "@/lib/instance-secrets";
import {
  createNpmUser,
  VerdaccioUserAlreadyRegisteredError,
  VerdaccioRegistrationDisabledError,
  VerdaccioUserCredentialConflictError,
  VerdaccioUnexpectedResponseError,
} from "@cinatra-ai/registries";
import { createHttpMarketplaceMcpClient } from "@cinatra-ai/marketplace-mcp-client/http-client";
import { getMarketplaceTermsAcceptance } from "@/lib/marketplace-terms";
import { reconcileRemoteFromVendorGet } from "@/lib/marketplace-reconcile";
import { detectMarketplaceEnvConflict } from "@/lib/marketplace-env-conflict";
import { withInstanceIdentityWriteLock } from "@/lib/instance-identity-write-lock";
import type { RemoteRegistryConnection } from "@/lib/instance-identity-store";
import { resolveRegistryUrl, shouldSelfRegisterRegistryUser } from "./registry-url";
import type { SetupErrorCode } from "../setup-flash";

// -----------------------------------------------------------------------------
// Validation — npm scope rules for namespace + display name.
//
// BOTH halves live in shared validator modules so one policy serves the wizard
// client island, this action and any non-browser caller: the namespace in
// src/lib/instance-namespace, the display name in
// src/lib/instance-identity-display-name (`instanceDisplayNameSchema`, the same
// schema this file used to declare inline).
// -----------------------------------------------------------------------------

// Codes-only flash protocol: build a `/setup/name?error=<code>` target. The
// <SearchParamToast> island in the setup layout maps the code to a STATIC
// message (src/app/setup/setup-flash.ts) — nothing URL-derived is toasted, so a
// crafted `?error=<spoofed link>` cannot inject toast text. Typing the arg as
// SetupErrorCode keeps every emitter in lockstep with the mount-site map.
function setupErrorHref(code: SetupErrorCode): string {
  return "/setup/name?error=" + code;
}

function redirectWithErrorCode(code: SetupErrorCode): never {
  redirect(setupErrorHref(code));
  // redirect throws; satisfies `never` return.
  throw new Error("unreachable");
}

// Verdaccio/npm tokens are opaque strings — avoid over-validating their shape.
// Reject only the clearly-broken: too short, or carrying whitespace/control
// chars (the usual sign of a copy-paste or trailing-newline accident in an
// instance .env file).
function isPlausibleRegistryToken(token: string): boolean {
  return token.length >= 16 && !/[\s\u0000-\u001f]/.test(token);
}

// Namespace-validation specifics are surfaced at the field by the wizard client
// island (src/app/setup/name/instance-namespace-input.tsx, which uses the shared
// composeNamespaceErrorMessage from @/lib/instance-namespace) and the
// administration rename modal (src/app/configuration/instance/rename-confirmation.tsx).
// This server action is the codes-only backstop: a namespace failure emits the
// `invalid-namespace` code, not the composed message (nothing URL-derived is
// toasted).

// -----------------------------------------------------------------------------
// Action
// -----------------------------------------------------------------------------

export async function saveInstanceIdentityAction(formData: FormData): Promise<void> {
  // Step 1 — Auth session. Email comes from the session, NEVER from the
  // form input.
  //
  // The setup wizard mutates registry identity for the entire instance;
  // allowing any authenticated user to submit would let a regular user
  // re-provision the registry under their chosen namespace and silently rotate
  // the platform's published scope.
  //
  // Env-var probing happens AFTER the auth gate so the ?error=... redirect
  // cannot be used as an oracle for whether the instance has
  // CINATRA_ENCRYPTION_KEY configured.
  const session = await requireAdminSession();
  const operatorEmail = session.user.email ?? "";
  if (!operatorEmail) {
    redirectWithErrorCode("operator-email-missing");
  }

  // Step 2 — Block re-provisioning when an identity row already exists. After
  // setup the ONLY paths that may mutate the identity are the admin-gated
  // edit/rename actions in /configuration/instance — both of which enforce the
  // freeze invariant.
  const existingIdentity = readInstanceIdentity();
  if (existingIdentity) {
    redirectWithErrorCode("identity-exists");
  }

  // Step 3 — CINATRA_ENCRYPTION_KEY pre-check. The /setup/key page is wizard
  // step 0 and blocks navigation here until the key is set, but we re-check at
  // the action layer because env vars can change between page render and submit
  // (process restart, operator pulled the var, etc.).
  if (!process.env.CINATRA_ENCRYPTION_KEY?.trim()) {
    redirectWithErrorCode("encryption-key-missing");
  }

  // Step 4 — Validate both fields.
  //
  // Display-name validation stays as Zod. Namespace validation routes through
  // the shared validator so client and server use one policy module.
  const displayNameParsed = instanceDisplayNameSchema.safeParse({
    instanceDisplayName: String(formData.get("instanceDisplayName") ?? ""),
  });
  if (!displayNameParsed.success) {
    redirectWithErrorCode("invalid-display-name");
  }
  const { instanceDisplayName } = displayNameParsed.data;

  const namespaceResult = validateInstanceNamespace(
    String(formData.get("instanceNamespace") ?? ""),
    { approvedExactNames: getApprovedInstanceNamespaces() },
  );
  if (!namespaceResult.ok) {
    redirectWithErrorCode("invalid-namespace");
  }
  // Always persist the canonical form.
  const instanceNamespace = namespaceResult.canonical;

  // Step 5/6 — Resolve the registry credentials. THREE provisioning modes:
  //
  //   (c) Marketplace mode (P6a-2b). When the instance has a marketplace
  //       account credential (MARKETPLACE_INSTANCE_TOKEN), reserve the
  //       namespace through the marketplace (`vendor_register_self`) — the
  //       marketplace is the authoritative namespace gate post-repoint and
  //       returns the registry URL + a one-time registry token.
  //
  //   (a) Pre-provisioned (locked-down registry). Operator pre-created the
  //       namespace out-of-band; supplies CINATRA_AGENT_REGISTRY_TOKEN + _URL
  //       + _SCOPE. Used for registries that run with self-signup disabled.
  //
  //   (b) Self-registration. No marketplace token + no pre-provisioned env →
  //       anonymous adduser against a self-signup-enabled local Verdaccio
  //       (dev/local).
  //
  // CONFLICT GUARD: (c) and (a) configured simultaneously is split-brain —
  // setup may persist a marketplace-issued token while runtime's env-override
  // path (loadVerdaccioConfigAsync) silently prefers the pre-provisioned env
  // values. Hard-fail with an operator-actionable error.
  const marketplaceInstanceToken = process.env.MARKETPLACE_INSTANCE_TOKEN?.trim();
  const envToken = process.env.CINATRA_AGENT_REGISTRY_TOKEN?.trim();
  const conflict = detectMarketplaceEnvConflict();
  if (conflict) {
    redirectWithErrorCode("marketplace-env-conflict");
  }

  let token: string;
  let password: string;
  const resolvedRegistryUrl: string = resolveRegistryUrl();
  let marketplaceRemote: RemoteRegistryConnection | undefined;

  if (marketplaceInstanceToken) {
    // Mode (c) — marketplace bootstrap. The ENTIRE flow (re-check existing
    // identity → remote register → remote rotate-if-null → encrypt → write)
    // runs inside the shared identity-write lock so two concurrent setup
    // submits cannot both pass an empty-row check and end up with the DB
    // holding a marketplace-revoked token. The function `return`s from
    // INSIDE the lock callback because we redirect — modes (a)/(b) fall
    // through to the common bottom-of-function write.
    //
    // This mode makes the instance a marketplace vendor, so the name step asks
    // the required question "Do you act as a trader?" (marketplace#354): "yes"
    // or "no", nothing else, and never a default.
    const traderAnswer = formData.get("is_trader");
    if (traderAnswer !== "yes" && traderAnswer !== "no") {
      redirectWithErrorCode("trader-required");
    }
    const expectedScope = `@${instanceNamespace}`;
    const terms = getMarketplaceTermsAcceptance();
    const client = createHttpMarketplaceMcpClient({ token: marketplaceInstanceToken });

    let redirectTarget: string | null = null;
    try {
      await withInstanceIdentityWriteLock(async () => {
        // Re-check existing identity INSIDE the lock — defends against a
        // concurrent setup submit that already wrote.
        const existingNow = readInstanceIdentity();
        if (existingNow) {
          redirectTarget = setupErrorHref("identity-exists");
          return;
        }

        const registered = await client.vendorRegisterSelf({
          namespace: expectedScope,
          terms_version: terms.termsVersion,
          terms_digest:  terms.termsDigest,
          terms_url:     terms.termsUrl,
          display_name:  instanceDisplayName,
          is_trader:     traderAnswer === "yes",
        });

        // Idempotent re-register returns null token — recover via self-rotate.
        let plaintext = registered.registry_token?.plaintext_token ?? null;
        if (!plaintext) {
          const rotated = await client.vendorRegistryTokenRotateSelf();
          plaintext = rotated.plaintext_token;
        }

        const marketplaceUrl = registered.registry_url || resolveRegistryUrl();
        const remote = reconcileRemoteFromVendorGet({
          previous: undefined,
          vendor: {
            vendor_id: registered.vendor_id,
            namespace: registered.namespace,
            tier: registered.tier,
            state: registered.state,
            profile_visibility: registered.profile_visibility,
            published_count: registered.published_count,
            has_registry_token: true,
            registry_url: marketplaceUrl,
          },
          namespace: expectedScope,
        });
        const tokenEnc = encryptSecret(plaintext, "vendor.token");
        // No in-app npm password in marketplace mode — keep the row shape
        // intact with a random placeholder; auth flows via the bearer.
        const passwordEnc = encryptSecret(randomBytes(32).toString("base64url"), "vendor.password");

        // Generate instanceId + the encrypted attach-secret inline so the
        // very first identity write already contains them. Boot-time
        // ensureInstanceId() then becomes a no-op for fresh installs.
        writeInstanceIdentity({
          instanceNamespace,
          instanceDisplayName,
          ...buildFreshInstanceIdentityDurableFields(),
          tokenCiphertext: tokenEnc.ciphertext,
          tokenIv: tokenEnc.iv,
          tokenAlgo: "aes-256-gcm",
          passwordCiphertext: passwordEnc.ciphertext,
          passwordIv: passwordEnc.iv,
          registryUrl: marketplaceUrl,
          firstPublishedAt: null,
          createdAt: new Date().toISOString(),
          registries: { remote },
        });
        invalidateInstanceIdentityCache();
      });
    } catch (e) {
      console.error("[saveInstanceIdentityAction] marketplace bootstrap failed:", e);
      redirectWithErrorCode("marketplace-register-failed");
    }
    if (redirectTarget) {
      redirect(redirectTarget);
    }
    revalidatePath("/setup");
    revalidatePath("/configuration/environment");
    redirect("/setup");
  } else if (envToken) {
    // Mode (a) — pre-provisioned token.
    if (!isPlausibleRegistryToken(envToken)) {
      redirectWithErrorCode("registry-token-malformed");
    }
    if (!process.env.CINATRA_AGENT_REGISTRY_URL?.trim()) {
      redirectWithErrorCode("registry-url-missing");
    }
    const expectedScope = `@${instanceNamespace}`;
    if (process.env.CINATRA_AGENT_REGISTRY_SCOPE?.trim() !== expectedScope) {
      redirectWithErrorCode("registry-scope-mismatch");
    }
    token = envToken;
    // The pre-provisioned flow has no in-app password — the operator holds the
    // htpasswd credential out-of-band. Persist a random placeholder so the
    // row's encrypted shape is intact; publish/install authenticate with the
    // token, never this password. Rotation = rotate the env token (config.ts
    // prefers it) or re-run setup. If CINATRA_AGENT_REGISTRY_PASSWORD is
    // supplied we store the real one for a future re-login flow.
    password =
      process.env.CINATRA_AGENT_REGISTRY_PASSWORD?.trim() ||
      randomBytes(32).toString("base64url");
  } else {
    if (!shouldSelfRegisterRegistryUser()) {
      await persistDeferredInstanceIdentity({
        instanceNamespace,
        instanceDisplayName,
        registryUrl: resolvedRegistryUrl,
      });
      revalidatePath("/setup");
      revalidatePath("/configuration/environment");
      redirect("/setup");
    }

    // Mode (b) — self-register on a registry that allows it. Generate a
    // 32-byte base64url password, then provision the npm user. The try/catch
    // covers ONLY the network call; the success-path redirect is OUTSIDE it
    // because Next.js's redirect() throws internally and must propagate.
    password = randomBytes(32).toString("base64url");
    try {
      const result = await createNpmUser({
        instanceNamespace,
        password,
        email: operatorEmail,
        registryUrl: resolveRegistryUrl(),
      });
      token = result.token;
    } catch (e) {
      if (e instanceof VerdaccioUserAlreadyRegisteredError) {
        redirectWithErrorCode("namespace-taken");
      }
      // cinatra#2500 — the namespace exists on the registry under different
      // credentials (routinely a stale user left behind by an app-data reset).
      // Actionable, not "see server logs".
      if (e instanceof VerdaccioUserCredentialConflictError) {
        // cinatra#3207 item 3 — the round-two reproduction read the redirect
        // response itself: 303, Location
        // `/setup/name?error=registry-user-credential-conflict`, no identity
        // row written. The person does get the static toast, but the SERVER
        // record carried only "POST /setup/name 303": this refusal and an
        // identity row that does not read back both return to the same step,
        // and nothing in the log separated them — which is why the first round
        // could not name the cause from the server side. One line ends that
        // ambiguity. The redirect road, its code and its message are unchanged.
        console.error(
          "[saveInstanceIdentityAction] registry-user-credential-conflict for namespace",
          instanceNamespace,
        );
        redirectWithErrorCode("registry-user-credential-conflict");
      }
      if (e instanceof VerdaccioRegistrationDisabledError) {
        await persistDeferredInstanceIdentity({
          instanceNamespace,
          instanceDisplayName,
          registryUrl: resolvedRegistryUrl,
        });
        revalidatePath("/setup");
        revalidatePath("/configuration/environment");
        redirect("/setup");
      }
      if (e instanceof VerdaccioUnexpectedResponseError) {
        // Operator preflight handover.
        redirectWithErrorCode("registry-unexpected-response");
      }
      // Emit a generic redirect message and log the full error server-side.
      // Reflecting the inner Error.message into the ?error= query param leaked
      // network diagnostics.
      console.error("[saveInstanceIdentityAction] unexpected registry error:", e);
      redirectWithErrorCode("registry-provision-failed");
      throw e; // unreachable; satisfies TS narrowing
    }
  }

  // Step 7 — Encrypt both secrets BEFORE writing to the DB. If either
  // encryption call throws (e.g. CINATRA_ENCRYPTION_KEY became invalid between
  // the pre-check and now), no partial state lands in metadata.
  //
  // Bind each ciphertext to its field name via AES-GCM aad.
  const tokenEnc = encryptSecret(token, "vendor.token");
  const passwordEnc = encryptSecret(password, "vendor.password");

  // Step 8 — Persist the identity row. When marketplace bootstrap (mode c) is
  // used, seed `registries.remote` from the marketplace vendor record so the
  // env-page registries tab is immediately accurate without waiting for the
  // first reconcile.
  // See the marketplace-mode block above for the instanceId + attach-secret
  // rationale (identity fields seeded inline at first write).
  writeInstanceIdentity({
    instanceNamespace,
    instanceDisplayName,
    ...buildFreshInstanceIdentityDurableFields(),
    tokenCiphertext: tokenEnc.ciphertext,
    tokenIv: tokenEnc.iv,
    tokenAlgo: "aes-256-gcm",
    passwordCiphertext: passwordEnc.ciphertext,
    passwordIv: passwordEnc.iv,
    registryUrl: resolvedRegistryUrl,
    firstPublishedAt: null,
    createdAt: new Date().toISOString(),
    ...(marketplaceRemote ? { registries: { remote: marketplaceRemote } } : {}),
  });

  // Step 9 — Invalidate caches and revalidate the setup + administration paths.
  invalidateInstanceIdentityCache();
  revalidatePath("/setup");
  revalidatePath("/configuration/environment");

  // Step 10 — Continue to the next wizard step.
  redirect("/setup");
}
