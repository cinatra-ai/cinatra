// @vitest-environment jsdom
/**
 * THE INLINE RUN PANEL'S SEED ASKS WITH THE HOST'S OWN CREDENTIAL (cinatra#2902).
 *
 * The panel's first act is to read the run it must draw. Until this slice that
 * read was made one way — a plain same-origin `fetch` with no `credentials` mode
 * — so on the embedded widget it carried no cookie (a `Lax` session cookie does
 * not travel cross-site), the guard answered it before the handler ran, and the
 * panel drew "Could not load agent run … — please try again." for ever.
 *
 * What this file pins:
 *
 *   · BROKER — the seed carries the broker headers AND explicit
 *     `credentials: "omit"`. Both come from the one shared builder, so a caller
 *     cannot forget the mode and send a cookie it must not send.
 *   · COOKIE — a PRESERVATION CONTROL. The first-party request is unchanged: the
 *     same URL, the same `Accept`, the same `cache: "no-store"`, NO widget header
 *     and NO `credentials` field, so the ambient session rides it exactly as it
 *     did before.
 *   · REFUSED — a host that cannot say who is asking issues NO request at all. A
 *     run is somebody's work; a mis-wired widget mount must not learn about one
 *     by firing a cookie-bound read from a frame that is same-origin to the app.
 *
 * `AgenticRunPanel` is stubbed: this file is about the request the WRAPPER makes.
 */
import React, { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

const panelProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("@cinatra-ai/agents/client-entry", () => ({
  AgenticRunPanel: (props: Record<string, unknown>) => {
    panelProps.current = props;
    return <div data-testid="run-panel-stub" />;
  },
}));
vi.mock("../use-agent-creation-progress", () => ({
  useAgentCreationProgress: () => [],
}));

import { LifecycleCardSurfaceProvider } from "@cinatra-ai/agents/lifecycle-card-runtime";
import { InlineAgentRunCard } from "../inline-agent-run-card";

const RUN_ID = "85bd2267-3f9a-4f0d-a1da-bb3a54f1a50d";
const SEED_URL = `/api/agents/runs/${RUN_ID}`;

const BROKER_AUTH = {
  headers: () => ({
    Authorization: "Bearer cit_site",
    "X-Cinatra-Widget-User-Token": "cwu_user",
    "X-Cinatra-Widget-Assistant": "wordpress",
    "X-Cinatra-Widget-Origin": "https://blog.example.com",
  }),
  credentials: "omit" as const,
};
const BROKER_FRAME = { assistant: "wordpress", instanceId: "inst-1" };

const cookieHost = (children: ReactNode) => (
  <LifecycleCardSurfaceProvider host="chat_thread">{children}</LifecycleCardSurfaceProvider>
);
const brokerHost = (children: ReactNode) => (
  <LifecycleCardSurfaceProvider host="site_widget" auth={BROKER_AUTH} frame={BROKER_FRAME}>
    {children}
  </LifecycleCardSurfaceProvider>
);
/** A non-cookie host whose credential the runtime REFUSED (no `auth` prop). */
const refusedHost = (children: ReactNode) => (
  <LifecycleCardSurfaceProvider host="site_widget">{children}</LifecycleCardSurfaceProvider>
);

const SEED_BODY = {
  status: "completed",
  error: null,
  inputParams: {},
  templateId: "tmpl-1",
  agentPackageName: "@cinatra-ai/blog-draft-writer-agent",
  agUiEnabled: true,
  taskId: null,
  traceId: null,
  messages: [],
  hitlContext: null,
};

let fetchCalls: Array<{ url: string; init: RequestInit }>;

beforeEach(() => {
  cleanup();
  fetchCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      fetchCalls.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        json: async () => SEED_BODY,
      } as unknown as Response;
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The headers of a recorded call, normalized to a lower-cased plain map. */
function headersOf(init: RequestInit): Record<string, string> {
  const raw = (init.headers ?? {}) as Record<string, string>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) out[k.toLowerCase()] = v;
  return out;
}

describe("the BROKER transport", () => {
  it("carries the broker headers and explicit credentials:\"omit\"", async () => {
    render(brokerHost(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");

    expect(fetchCalls).toHaveLength(1);
    const [call] = fetchCalls;
    expect(call.url).toBe(SEED_URL);
    // The mode is EXPLICIT. Without it the browser's default would attach the
    // same-origin cookie, which is the identity this branch must not use.
    expect(call.init.credentials).toBe("omit");
    const headers = headersOf(call.init);
    expect(headers["x-cinatra-widget-user-token"]).toBe("cwu_user");
    expect(headers["x-cinatra-widget-assistant"]).toBe("wordpress");
    expect(headers["x-cinatra-widget-origin"]).toBe("https://blog.example.com");
    expect(headers["authorization"]).toBe("Bearer cit_site");
    // …and the seed's own header is still there beside them.
    expect(headers["accept"]).toBe("application/json");
  });

  it("draws the panel — the failure line is absent", async () => {
    render(brokerHost(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");
    expect(screen.queryByText(/Could not load agent run/i)).toBeNull();
  });
});

describe("PRESERVATION CONTROL — the signed-in cookie branch is unchanged", () => {
  it("makes the SAME request it made before this slice", async () => {
    render(cookieHost(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");

    expect(fetchCalls).toHaveLength(1);
    const [call] = fetchCalls;
    expect(call.url).toBe(SEED_URL);
    expect(call.init.method).toBe("GET");
    expect(call.init.cache).toBe("no-store");
    // NO `credentials` field at all — the ambient session rides the request the
    // way it always has. Setting one here, even to a permissive value, would be
    // a change to a first-party path this slice must not touch.
    expect("credentials" in call.init).toBe(false);
    expect(headersOf(call.init)).toEqual({ accept: "application/json" });
  });

  it("never presents a widget header on the cookie branch", async () => {
    render(cookieHost(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");
    const headers = headersOf(fetchCalls[0].init);
    for (const name of Object.keys(headers)) {
      expect(name.startsWith("x-cinatra-widget-")).toBe(false);
    }
  });
});

describe("a host that cannot say who is asking issues no request", () => {
  it("asks NOTHING and says so, rather than firing a cookie-bound read", async () => {
    render(refusedHost(<InlineAgentRunCard runId={RUN_ID} />));
    await waitFor(() =>
      expect(screen.getByText(/cannot be shown here/i)).toBeTruthy(),
    );
    expect(fetchCalls).toHaveLength(0);
    expect(screen.queryByTestId("run-panel-stub")).toBeNull();
  });
});

// cinatra#2997 — the panel re-reads the run's review slot after the run
// finishes, so the placeholder can become the review screen without anybody
// asking. That read is the SAME route the seed is, so it must travel on the SAME
// credential: the wrapper hands the panel a reader built by the one shared
// builder, and a host that cannot say who is asking hands it nothing at all.
describe("the review-slot reader asks with the host's own credential", () => {
  it("BROKER: the slot read carries the widget headers and omits cookies", async () => {
    render(brokerHost(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");
    await waitFor(() => expect(panelProps.current).not.toBeNull());

    const read = panelProps.current!.readReviewSlot as () => Promise<unknown>;
    expect(typeof read).toBe("function");
    fetchCalls = [];
    await read();

    expect(fetchCalls).toHaveLength(1);
    const call = fetchCalls[0];
    expect(call.url).toBe(SEED_URL);
    expect(call.init.credentials).toBe("omit");
    const headers = headersOf(call.init);
    expect(headers["x-cinatra-widget-user-token"]).toBe("cwu_user");
    expect(headers["authorization"]).toBe("Bearer cit_site");
  });

  it("COOKIE: the first-party slot read is the first-party request, unchanged", async () => {
    render(cookieHost(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");
    await waitFor(() => expect(panelProps.current).not.toBeNull());

    fetchCalls = [];
    await (panelProps.current!.readReviewSlot as () => Promise<unknown>)();

    expect(fetchCalls).toHaveLength(1);
    expect("credentials" in fetchCalls[0].init).toBe(false);
    for (const name of Object.keys(headersOf(fetchCalls[0].init))) {
      expect(name.startsWith("x-cinatra-widget-")).toBe(false);
    }
  });

  // cinatra#3046 — and it carries the slot's THIRD fact. Without it the
  // conversation's card cannot tell a run parked on the review of what it
  // produced from a run parked on a question, and it drew the question, with a
  // live Continue on it.
  it("carries the produced-review park through, on the host's own credential", async () => {
    render(brokerHost(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");
    await waitFor(() => expect(panelProps.current).not.toBeNull());

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        fetchCalls.push({ url: String(url), init });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...SEED_BODY,
            status: "pending_approval",
            reviewGate: { ref: "lcr-park", awaiting: false, producedReviewPark: true, beforePublishDecision: true },
          }),
        } as unknown as Response;
      }),
    );

    const read = panelProps.current!.readReviewSlot as () => Promise<unknown>;
    // red-first-expect: The reader carries the order of the review and the publish decision
    expect(await read(), "The reader carries the order of the review and the publish decision").toEqual({
      ref: "lcr-park",
      awaiting: false,
      producedReviewPark: true,
      beforePublishDecision: true,
    });
  });

  // cinatra#4217 — the frame renews its credential while it stays open, so a
  // slot read made AFTER a renewal must carry the renewed token, not the one the
  // reader was built with. RED BEFORE THE CURE: the reader built its request
  // once, when the panel mounted, and every later look sent those headers.
  it("BROKER: a slot read after a renewal carries the renewed token", async () => {
    let userToken = "cwu_first";
    let transportToken = "cit_first";
    const renewingAuth = {
      headers: () => ({
        Authorization: `Bearer ${transportToken}`,
        "X-Cinatra-Widget-User-Token": userToken,
        "X-Cinatra-Widget-Assistant": "wordpress",
        "X-Cinatra-Widget-Origin": "https://blog.example.com",
      }),
      credentials: "omit" as const,
    };
    render(
      <LifecycleCardSurfaceProvider host="site_widget" auth={renewingAuth} frame={BROKER_FRAME}>
        <InlineAgentRunCard runId={RUN_ID} />
      </LifecycleCardSurfaceProvider>,
    );
    await screen.findByTestId("run-panel-stub");
    await waitFor(() => expect(panelProps.current).not.toBeNull());
    const read = panelProps.current!.readReviewSlot as () => Promise<unknown>;

    // The frame renews: same declaration, new tokens behind its callback.
    userToken = "cwu_renewed";
    transportToken = "cit_renewed";
    fetchCalls = [];
    await read();

    expect(fetchCalls).toHaveLength(1);
    const headers = headersOf(fetchCalls[0].init);
    expect(headers["x-cinatra-widget-user-token"]).toBe("cwu_renewed");
    expect(headers["authorization"]).toBe("Bearer cit_renewed");
    expect(fetchCalls[0].init.credentials).toBe("omit");
  });

  it("REFUSED: no reader is handed down, so nothing is ever read", async () => {
    panelProps.current = null;
    render(refusedHost(<InlineAgentRunCard runId={RUN_ID} />));
    await waitFor(() =>
      expect(screen.getByText(/cannot be shown here/i)).toBeTruthy(),
    );
    expect(panelProps.current).toBeNull();
    expect(fetchCalls).toHaveLength(0);
  });
});

// cinatra#4217 fold 1 (pre-1 MF5) — the panel's FIRST read and its retries.
// The site widget's frame renews its credential while it stays open, so a
// first read can leave with one pair and reach the server after a renewal
// replaced it. RED AT a895dbef: the seed built its request once, outside its
// load, so a retry carried the first pair again, and a refusal of the first
// pair was terminal ("You do not have access") although the renewed pair was
// valid.
describe("the seed read across a renewal (cinatra#4217 fold 1)", () => {
  /** A broker credential whose tokens the frame replaces in place. */
  function renewingHost() {
    const tokens = { user: "cwu_first", transport: "cit_first" };
    const auth = {
      headers: () => ({
        Authorization: `Bearer ${tokens.transport}`,
        "X-Cinatra-Widget-User-Token": tokens.user,
        "X-Cinatra-Widget-Assistant": "wordpress",
        "X-Cinatra-Widget-Origin": "https://blog.example.com",
      }),
      credentials: "omit" as const,
    };
    const renew = () => {
      tokens.user = "cwu_renewed";
      tokens.transport = "cit_renewed";
    };
    const host = (children: ReactNode) => (
      <LifecycleCardSurfaceProvider host="site_widget" auth={auth} frame={BROKER_FRAME}>
        {children}
      </LifecycleCardSurfaceProvider>
    );
    return { host, renew };
  }

  /** fetch answers `first` to the first read (running `during` while it is on
   *  its way) and the seed to every later one. */
  function firstAnswer(status: number, during: () => void = () => undefined) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        fetchCalls.push({ url: String(url), init });
        if (fetchCalls.length === 1) {
          during();
          return { ok: false, status, json: async () => ({}) } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => SEED_BODY } as unknown as Response;
      }),
    );
  }

  it("BROKER: a first read refused after a renewal is read once more with the renewed token", async () => {
    const { host, renew } = renewingHost();
    firstAnswer(401, renew);
    render(host(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");
    expect(screen.queryByText(/do not have access/i)).toBeNull();
    expect(fetchCalls).toHaveLength(2);
    expect(headersOf(fetchCalls[0].init)["x-cinatra-widget-user-token"]).toBe("cwu_first");
    const again = headersOf(fetchCalls[1].init);
    expect(again["x-cinatra-widget-user-token"]).toBe("cwu_renewed");
    expect(again["authorization"]).toBe("Bearer cit_renewed");
    expect(fetchCalls[1].init.credentials).toBe("omit");
  });

  it("BROKER: the retry of a transient first answer carries the renewed token", async () => {
    const { host, renew } = renewingHost();
    firstAnswer(503, renew);
    render(host(<InlineAgentRunCard runId={RUN_ID} />));
    await screen.findByTestId("run-panel-stub");
    expect(fetchCalls).toHaveLength(2);
    expect(headersOf(fetchCalls[1].init)["x-cinatra-widget-user-token"]).toBe("cwu_renewed");
    expect(headersOf(fetchCalls[1].init)["authorization"]).toBe("Bearer cit_renewed");
  });

  it("BROKER cap: refusals that each cross a renewal end after two renewed looks (RENEWED_SENDS = 2)", async () => {
    const tokens = { n: 0 };
    const auth = {
      headers: () => ({
        Authorization: `Bearer cit_${tokens.n}`,
        "X-Cinatra-Widget-User-Token": `cwu_${tokens.n}`,
        "X-Cinatra-Widget-Assistant": "wordpress",
        "X-Cinatra-Widget-Origin": "https://blog.example.com",
      }),
      credentials: "omit" as const,
    };
    // Every look is refused, and the frame renews while each is on its way, so
    // each refused look sees new headers.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        fetchCalls.push({ url: String(url), init });
        tokens.n += 1;
        return { ok: false, status: 401, json: async () => ({}) } as unknown as Response;
      }),
    );
    render(
      <LifecycleCardSurfaceProvider host="site_widget" auth={auth} frame={BROKER_FRAME}>
        <InlineAgentRunCard runId={RUN_ID} />
      </LifecycleCardSurfaceProvider>,
    );
    await waitFor(() => expect(screen.getByText(/do not have access/i)).toBeTruthy());
    expect(fetchCalls, "the first look and two renewed looks").toHaveLength(3);
    expect(fetchCalls.map((c) => headersOf(c.init)["x-cinatra-widget-user-token"])).toEqual([
      "cwu_0",
      "cwu_1",
      "cwu_2",
    ]);
    expect(screen.queryByTestId("run-panel-stub")).toBeNull();
  });

  it("BROKER control: a refusal whose headers did not change stays terminal after one read", async () => {
    firstAnswer(401);
    render(brokerHost(<InlineAgentRunCard runId={RUN_ID} />));
    await waitFor(() => expect(screen.getByText(/do not have access/i)).toBeTruthy());
    expect(fetchCalls).toHaveLength(1);
    expect(screen.queryByTestId("run-panel-stub")).toBeNull();
  });

  // cinatra#4217 fold 2 (pre-2 MUST-FIX 1): the OTHER order. The server
  // commits the renewed pair and spends the first one, but its answer is still
  // on its way: the frame has not installed the renewed pair when the refusal
  // of the first read comes back, so the headers built at the refusal are still
  // the refused ones. RED AT 2c98c0e4: the refusal was terminal at once ("You
  // do not have access"), and the renewed pair, installed a moment later,
  // reached no reader.
  /** A broker credential whose renewal answer the test holds back. */
  function renewalOnItsWay() {
    const tokens = { user: "cwu_first", transport: "cit_first" };
    let pending = true;
    let settle!: () => void;
    const settledOnce = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const settled = vi.fn(() => (pending ? settledOnce : Promise.resolve()));
    const auth = {
      headers: () => ({
        Authorization: `Bearer ${tokens.transport}`,
        "X-Cinatra-Widget-User-Token": tokens.user,
        "X-Cinatra-Widget-Assistant": "wordpress",
        "X-Cinatra-Widget-Origin": "https://blog.example.com",
      }),
      credentials: "omit" as const,
      renewal: { pending: () => pending, settled },
    };
    /** The renewal answers: `renewed` installs the new pair first, as the
     *  frame's scheduler does before it stops counting the request in flight. */
    const answer = (renewed: boolean) => {
      if (renewed) {
        tokens.user = "cwu_renewed";
        tokens.transport = "cit_renewed";
      }
      pending = false;
      settle();
    };
    /** The renewal ENDS the chain instead (fold 3): the frame drops its pair. */
    const drop = () => {
      tokens.user = "";
      tokens.transport = "";
      pending = false;
      settle();
    };
    const host = (children: ReactNode) => (
      <LifecycleCardSurfaceProvider host="site_widget" auth={auth} frame={BROKER_FRAME}>
        {children}
      </LifecycleCardSurfaceProvider>
    );
    return { host, answer, drop, settled };
  }

  it("BROKER MF5 order 2: a refusal that returns before the renewed pair is installed waits for the renewal, then reads with the renewed pair", async () => {
    const { host, answer, settled } = renewalOnItsWay();
    firstAnswer(401);
    render(host(<InlineAgentRunCard runId={RUN_ID} />));
    // The read is now waiting on the renewal; nothing else can move until the
    // test answers it, so these readings need no wait of their own (fold 3,
    // pre-3 NOTE 5: no sleep).
    await waitFor(() => expect(settled).toHaveBeenCalled());
    expect(screen.queryByText(/do not have access/i), "not terminal while the renewal is on its way").toBeNull();
    expect(fetchCalls, "no second read before the renewal answered").toHaveLength(1);
    answer(true);
    await screen.findByTestId("run-panel-stub");
    expect(fetchCalls).toHaveLength(2);
    expect(headersOf(fetchCalls[0].init)["x-cinatra-widget-user-token"]).toBe("cwu_first");
    const again = headersOf(fetchCalls[1].init);
    expect(again["x-cinatra-widget-user-token"]).toBe("cwu_renewed");
    expect(again["authorization"]).toBe("Bearer cit_renewed");
    expect(fetchCalls[1].init.credentials).toBe("omit");
  });

  it("BROKER MF5 order 2 control: a renewal that brings no new pair leaves the refusal terminal after one read", async () => {
    const { host, answer } = renewalOnItsWay();
    firstAnswer(401);
    render(host(<InlineAgentRunCard runId={RUN_ID} />));
    answer(false);
    await waitFor(() => expect(screen.getByText(/do not have access/i)).toBeTruthy());
    expect(fetchCalls).toHaveLength(1);
    expect(screen.queryByTestId("run-panel-stub")).toBeNull();
  });

  // cinatra#4217 fold 3 (pre-3 untested branches): a renewal that ENDS the
  // chain, and an unmount while the read waits for the renewal. The first is
  // red at 749d92f2 (fold 2 sent one more read with the emptied headers); the
  // second is green there too.
  it("BROKER: a renewal that ends the chain leaves the refusal terminal and sends nothing without a token", async () => {
    const { host, drop, settled } = renewalOnItsWay();
    firstAnswer(401);
    render(host(<InlineAgentRunCard runId={RUN_ID} />));
    await waitFor(() => expect(settled).toHaveBeenCalled());
    drop();
    // One macrotask turn drains every promise the drop settles. RED AT
    // 749d92f2: the fold-2 rule saw the headers change (to empty values) and
    // read once more without a user token.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchCalls, "no tokenless read").toHaveLength(1);
    await waitFor(() => expect(screen.getByText(/do not have access/i)).toBeTruthy());
    expect(fetchCalls).toHaveLength(1);
    expect(screen.queryByTestId("run-panel-stub")).toBeNull();
  });

  it("BROKER: an unmount while the first read waits for the renewal sends nothing more", async () => {
    const { host, answer, settled } = renewalOnItsWay();
    firstAnswer(401);
    const { unmount } = render(host(<InlineAgentRunCard runId={RUN_ID} />));
    await waitFor(() => expect(settled).toHaveBeenCalled());
    unmount();
    answer(true);
    // One macrotask turn drains every promise the answer settles.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchCalls).toHaveLength(1);
  });

  it("COOKIE control: a first-party refusal stays terminal after one read", async () => {
    firstAnswer(403);
    render(cookieHost(<InlineAgentRunCard runId={RUN_ID} />));
    await waitFor(() => expect(screen.getByText(/do not have access/i)).toBeTruthy());
    expect(fetchCalls).toHaveLength(1);
  });
});
