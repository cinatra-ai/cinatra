// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectWindowProvider, type ConnectWindowInput } from "../connect-window";
import { NangoManagedApiCard } from "../nango-managed-api-card";
import { NangoUserConnectButton, NangoUserConnectCard } from "../nango-user-connect-button";
import { toast } from "../toast";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("../toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const settings = { baseURL: "https://connect.example", apiURL: "https://api.example" };
const props = { connectorKey: "sample", nangoFrontendConfig: settings };
const connection = { providerConfigKey: "provider", connectionId: "id" };
const request = vi.fn<typeof fetch>();
const handle = { close: vi.fn(), setSessionToken: vi.fn() };
const open = vi.fn(async (_input: ConnectWindowInput) => handle);

beforeEach(() => {
  vi.stubGlobal("fetch", request);
  request.mockImplementation(async () => Response.json({ sessionToken: "token" }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe.each(["button", "managed card"])("%s", (surface) => {
  const button = surface === "button";
  beforeEach(() => {
    render(
      <ConnectWindowProvider open={open}>
        {button ? <NangoUserConnectButton {...props} /> : <NangoManagedApiCard {...props} title="Sample" usesConnectUI />}
      </ConnectWindowProvider>,
    );
  });

  it("awaits the window before requesting and setting the session token", async () => {
    const ready = Promise.withResolvers<typeof handle>();
    open.mockReturnValueOnce(ready.promise);
    const control = screen.getByRole("button");
    fireEvent.click(control);
    expect(open.mock.calls[0][0].settings).toBe(settings);
    expect(control.hasAttribute("disabled")).toBe(true);
    expect(request).not.toHaveBeenCalled();
    ready.resolve(handle);
    await waitFor(() => expect(handle.setSessionToken).toHaveBeenCalledWith("token"));
    expect(request).toHaveBeenCalledWith("/api/nango/connect/session", expect.objectContaining({ method: "POST" }));
  });

  it.each(["open", "session", "save", "event"])("reports a failure during %s and allows retry", async (stage) => {
    const message = "Connection failed";
    const failure = Response.json({ error: message }, { status: 400 });
    if (stage === "open") open.mockRejectedValueOnce(new Error(message));
    if (stage === "session") request.mockResolvedValueOnce(failure);
    const control = screen.getByRole("button");
    fireEvent.click(control);
    if (stage === "save" || stage === "event") {
      await waitFor(() => expect(handle.setSessionToken).toHaveBeenCalled());
      const input = open.mock.calls[0][0];
      if (stage === "save") {
        request.mockResolvedValueOnce(failure);
        await act(async () => input.onConnected(connection));
      } else {
        act(() => input.onError(message));
      }
    }
    await waitFor(() => expect(control.hasAttribute("disabled")).toBe(false));
    if (button) expect(toast.error).toHaveBeenCalledWith(message);
    else expect(screen.getByText(message)).toBeTruthy();
    if (stage === "open") expect(request).not.toHaveBeenCalled();
    else if (stage === "event") expect(handle.close).not.toHaveBeenCalled();
    else expect(handle.close).toHaveBeenCalledTimes(1);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("saves the connection, closes and refreshes", async () => {
    const control = screen.getByRole("button");
    fireEvent.click(control);
    await waitFor(() => expect(handle.setSessionToken).toHaveBeenCalled());
    await act(async () => open.mock.calls[0][0].onConnected(connection));
    const [url, options] = request.mock.calls[1];
    expect(url).toBe("/api/nango/connections/save");
    expect(JSON.parse(String(options?.body))).toEqual({
      connectorKey: props.connectorKey,
      ...connection,
      ...(button ? { scope: "user" } : {}),
    });
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(control.hasAttribute("disabled")).toBe(false);
  });

  it("allows retry when the window closes", async () => {
    const control = screen.getByRole("button");
    fireEvent.click(control);
    await waitFor(() => expect(handle.setSessionToken).toHaveBeenCalled());
    act(() => open.mock.calls[0][0].onClosed());
    expect(control.hasAttribute("disabled")).toBe(false);
    expect(handle.close).not.toHaveBeenCalled();
  });
});

it("reports a session failure only to the supplied error handler", async () => {
  const onError = vi.fn();
  request.mockRejectedValueOnce(new Error("Offline"));
  render(
    <ConnectWindowProvider open={open}>
      <NangoUserConnectButton {...props} onError={onError} />
    </ConnectWindowProvider>,
  );
  const control = screen.getByRole("button");
  fireEvent.click(control);
  await waitFor(() => expect(onError).toHaveBeenCalledWith("Offline"));
  expect(toast.error).not.toHaveBeenCalled();
  expect(handle.close).toHaveBeenCalledTimes(1);
  expect(control.hasAttribute("disabled")).toBe(false);
});

it("does not close a managed window twice if the session fails after dismissal", async () => {
  const session = Promise.withResolvers<Response>();
  request.mockReturnValueOnce(session.promise);
  render(
    <ConnectWindowProvider open={open}>
      <NangoManagedApiCard {...props} title="Sample" usesConnectUI />
    </ConnectWindowProvider>,
  );
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(request).toHaveBeenCalled());
  act(() => open.mock.calls[0][0].onClosed());
  session.reject(new Error("Offline"));
  await screen.findByText("Offline");
  expect(handle.close).not.toHaveBeenCalled();
});

it("disables only actions that need a window outside the provider", () => {
  const override = vi.fn();
  render(
    <>
      <NangoUserConnectButton {...props} />
      <NangoUserConnectCard {...props} title="User" icon={null} />
      <NangoManagedApiCard {...props} title="Managed" usesConnectUI />
      <NangoManagedApiCard {...props} title="Whole card" usesConnectUI clickToConnect />
      <NangoUserConnectButton {...props} connectLabel="Override" onClickOverride={override} />
      <NangoManagedApiCard {...props} title="Setup" usesConnectUI connectionServiceReady={false} />
    </>,
  );
  const disabled = screen.getAllByRole("button").filter((control) => control.hasAttribute("disabled"));
  expect(disabled).toHaveLength(4);
  fireEvent.click(screen.getByRole("button", { name: "Override" }));
  expect(override).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Configure connection service" }));
  expect(router.push).toHaveBeenCalledWith("/setup/secrets");
  expect(request).not.toHaveBeenCalled();
});

// red-first-pin: keeps the prerequisite dialog reachable without a provider
it("keeps the prerequisite dialog reachable without a provider", async () => {
  render(<NangoManagedApiCard {...props} title="Sample" usesConnectUI prerequisiteErrorMessage="Missing prerequisite" />);
  fireEvent.click(screen.getByRole("button"));
  await screen.findByText("Missing prerequisite");
});
