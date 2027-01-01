# Marketplace moderation credentials

The cinatra instance talks to the remote marketplace with **two distinct
bearer credentials**, partitioned by authority. Reading the consumer credential
for an admin operation is a confused-deputy, so the two are never
interchangeable and there is **no fallback** from one to the other.

| Credential | Identity | Used for |
| --- | --- | --- |
| `MARKETPLACE_INSTANCE_TOKEN`, else the stored marketplace login of an attached instance | This instance's **consumer / self** identity | Listing and managing *this instance's own* extension submissions (`extension_submission_list_self`, `extension_submit_for_review`, `extension_submission_withdraw`), and its own vendor steps (vendor application, `vendor_register_self`, `vendor_get_self`, `vendor_profile_visibility_set`, `vendor_registry_token_rotate_self`). |
| `MARKETPLACE_ADMIN_TOKEN` | The **admin / moderator** identity (`PRINCIPAL_ADMIN`-bound) | Moderating *all vendors'* submissions and vendor applications: `extension_submission_list_admin`, `extension_submission_approve`, `extension_submission_reject`, `extension_submission_promotion_retry`, and the vendor-application moderation abilities. |

## The instance's own credential

Every consumer / self step reads one resolver,
`resolveConsumerOrVendorMarketplaceToken` in `src/lib/marketplace-credentials.ts`.
Its order:

1. `MARKETPLACE_INSTANCE_TOKEN`, when it is set. A token in the environment
   always takes precedence.
2. Else the stored marketplace login of an attached instance (the consumer
   attachment that `instance_attach_self` writes, sent as HTTP Basic).
3. Else the legacy stored vendor token — but only for the vendor application
   steps. The steps below never read that slot: setup stores a private
   registry credential there, and a registry credential must never reach the
   marketplace. They read `resolveConsumerOrVendorMarketplaceTokenOrUndefined`,
   which stops after step 2.

So an attached instance needs no `MARKETPLACE_INSTANCE_TOKEN` for these steps:

- the vendor application steps on the Registries tab;
- vendor register, status, profile visibility and registry token rotation on
  the Registries tab;
- the My extension submissions page and its withdraw action;
- the instance's own submissions in the approvals inbox, and withdraw there;
- `cinatra extensions submit <tarball> --app-url <instance>` (or
  `--profile <name>`), through the instance: the CLI posts the submission to `POST /api/cli/extensions/submit` (platform admin, scope
  `cli:extensions:write`), and the instance sends it to the marketplace with
  its own credential. The credential never leaves the instance: the route
  answers only the documented fields of the marketplace's answer and, for a
  failure, a sentence of its own with the state, date and link of a refused
  submission, or with a code when the marketplace cannot be reached
  (`marketplace-unreachable`) or answers with HTTP 413 (`marketplace-too-large`, with
  413); it reads at most 72 MiB of request body. When the
  instance holds none, the route answers 409 with the code
  `marketplace-login-missing`. A marketplace token in the CLI's shell
  environment (`CINATRA_MARKETPLACE_VENDOR_TOKEN` or
  `MARKETPLACE_INSTANCE_TOKEN`) still makes the CLI submit directly.

The admin credential never falls back to this one, and this one never falls
back to the admin credential.

## Both credentials

Both surfaces are additionally gated cinatra-side by `requireAdminSession()`, and
the marketplace independently enforces the `cinatra_vendor_approve` (WP
`CAP_VENDOR_APPROVE`) capability on the token regardless of which one is
presented.

## Migration note — extension-submission moderation now requires `MARKETPLACE_ADMIN_TOKEN`

Extension-submission moderation (the `/configuration/marketplace/submissions/admin`
queue and the **Extension submissions** section of the unified
`/configuration/approvals` inbox) previously authenticated with
`MARKETPLACE_INSTANCE_TOKEN`. It now resolves `MARKETPLACE_ADMIN_TOKEN`, matching
vendor-application moderation and the catalog sync-worker partition.

**If your self-hosted install moderated extension submissions with only
`MARKETPLACE_INSTANCE_TOKEN` set, set `MARKETPLACE_ADMIN_TOKEN` as well.** Until
you do, extension-submission moderation **fails closed** — this is intended, not a
regression:

- The admin queue page shows an inline banner naming `MARKETPLACE_ADMIN_TOKEN`.
- In the unified approvals inbox, the **Extension submissions** section is hidden
  with a discoverable "not configured" hint (the marketplace is otherwise still
  connected via the instance token).
- Approve / reject / promotion-retry actions surface the operator-visible
  `admin-token-missing` message rather than an opaque error.

The consumer/self surfaces (`My submissions`, withdraw) keep working on
`MARKETPLACE_INSTANCE_TOKEN` unchanged, or on the stored marketplace login of an
attached instance when that variable is not set.
