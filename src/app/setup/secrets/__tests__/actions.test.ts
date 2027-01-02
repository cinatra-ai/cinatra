/**
 * cinatra#5500 — the save action of the Secrets step saves through the
 * connection-service setup provider (SDK S2), after the same administrator rule
 * the page asks, and then returns the operator to the wizard.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { SETUP_FLASH_TOASTS } from "../../setup-flash";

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

  it.each([
    ["secret-key-rejected", "connection-service-key-refused",
      "The connection service did not accept this secret key. Nothing was changed. Check the key, then try again."],
    ["unreachable", "connection-service-unreachable",
      "The connection service could not be reached. Nothing was changed. Check that it is running and that the server URL is right, then try again."],
    ["service-unavailable", "connection-service-failed",
      "The connection service answered with an error. Nothing was changed. Check the server URL and the logs of the service, then try again."],
    ["changed-meanwhile", "connection-service-changed-meanwhile",
      "The settings were changed meanwhile. Nothing was saved. Load the page again, then try again."],
    ["set-by-environment", "connection-service-set-by-environment",
      "The environment of this instance sets the secret key or the server URL. Nothing was changed. Leave that field blank, or change the value in the environment."],
    ["secret-key-required", "connection-service-key-required",
      "A new server URL needs the secret key of that service with it. Nothing was changed. Enter both, then try again."],
  ])("stays on the step and says why, when the provider refuses with %s", async (code, shown, message) => {
    save.mockRejectedValue(Object.assign(new Error("a text that is not shown"), { code }));
    const { saveConnectionServiceSetupAction } = await import("../actions");
    const end = await saveConnectionServiceSetupAction(form()).catch((reason: unknown) => String(reason));
    expect(end).toBe(`Error: NEXT_REDIRECT:/setup/secrets?stay=1&error=${shown}`);
    expect(SETUP_FLASH_TOASTS.filter((toast) => toast.value === shown)).toStrictEqual([
      { param: "error", value: shown, message, variant: "error" },
    ]);
  });

  // red-first-pin: leaves an error without such a code as it is
  it("leaves an error without such a code as it is", async () => {
    const { saveConnectionServiceSetupAction } = await import("../actions");
    for (const code of ["constructor", "ECONNREFUSED", 401, undefined]) {
      const failure = Object.assign(new Error("something else"), { code });
      save.mockRejectedValue(failure);
      await expect(saveConnectionServiceSetupAction(form())).rejects.toBe(failure);
    }
  });

  it("does not redirect when the provider refuses the save", async () => {
    save.mockRejectedValue(new Error("refused by the provider"));
    const { saveConnectionServiceSetupAction } = await import("../actions");
    await expect(saveConnectionServiceSetupAction(form())).rejects.toThrow("refused by the provider");
  });
});
