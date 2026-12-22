/**
 * cinatra#5500 — the save action of the Secrets step saves through the
 * connection-service setup provider (SDK S2), after the same administrator rule
 * the page asks, and then returns the operator to the wizard.
 */
// red-first-expect: Cannot find module '/src/app/setup/secrets/actions'
import { describe, it, expect, vi, beforeEach } from "vitest";

const requireActorContext = vi.fn();
const isOrgAdmin = vi.fn();
const getConnectionServiceSetupProvider = vi.fn();
const save = vi.fn();

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("@/lib/auth-session", () => ({
  requireActorContext: () => requireActorContext(),
}));
vi.mock("@/lib/connector-policy", () => ({
  isOrgAdmin: (actor: unknown) => isOrgAdmin(actor),
}));
vi.mock("@/lib/connection-service-setup", () => ({
  getConnectionServiceSetupProvider: () => getConnectionServiceSetupProvider(),
}));

function form(): FormData {
  const formData = new FormData();
  formData.set("secretKey", "new-key");
  formData.set("serverUrl", "");
  return formData;
}

beforeEach(() => {
  vi.clearAllMocks();
  requireActorContext.mockResolvedValue({ orgRole: "org_admin" });
  isOrgAdmin.mockReturnValue(true);
  save.mockResolvedValue(undefined);
  getConnectionServiceSetupProvider.mockReturnValue({ describe: vi.fn(), save });
});

describe("saveConnectionServiceSetupAction", () => {
  it("hands the submitted form to the provider and then returns to the wizard", async () => {
    const { saveConnectionServiceSetupAction } = await import("../actions");
    const formData = form();
    await expect(saveConnectionServiceSetupAction(formData)).rejects.toThrow("NEXT_REDIRECT:/setup");
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(formData);
  });

  it("refuses a caller who is no administrator before it reaches the provider", async () => {
    isOrgAdmin.mockReturnValue(false);
    const { saveConnectionServiceSetupAction } = await import("../actions");
    await expect(saveConnectionServiceSetupAction(form())).rejects.toThrow(/administrator/);
    expect(getConnectionServiceSetupProvider).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("fails without a provider, and does not redirect", async () => {
    getConnectionServiceSetupProvider.mockReturnValue(null);
    const { saveConnectionServiceSetupAction } = await import("../actions");
    await expect(saveConnectionServiceSetupAction(form())).rejects.toThrow(
      "No installed connector provides the connection service setup.",
    );
  });

  it("does not redirect when the provider refuses the save", async () => {
    save.mockRejectedValue(new Error("refused by the provider"));
    const { saveConnectionServiceSetupAction } = await import("../actions");
    await expect(saveConnectionServiceSetupAction(form())).rejects.toThrow("refused by the provider");
  });
});
