"""A model step that answered a failure runs ONCE (cinatra#4220).

When a bridge step's model answers a failure (a non-empty ``error.code`` the
step does not list in ``completed_error_codes``), /api/llm-bridge answers HTTP
422 with ``{"error", "code": "STEP_DECLARED_FAILURE", "stepErrorCode"}`` (no
model text).
That answer is final. The pinned WayFlow ``ApiCallStep`` sends every non-2xx
answer up to three times, so without the loader's stop a failed step would ask
the model three times and only then fail, with the raw
``error executing POST request ...: 422, {...}`` text as the run's error.

These tests drive the REAL ``ApiCallStep`` of the pinned wayflowcore, patched by
``_patch_api_call_step_bridge_token``. Only the network is replaced: the step's
own ``httpx.AsyncClient`` gets a transport that counts the requests it receives:

  - a STEP_DECLARED_FAILURE answer is requested once and ends the step with a
    StepDeclaredFailureError that carries the bridge's own sentence as data;
  - every other non-2xx answer (another 422, a 500) keeps WayFlow's three tries;
  - EVERY call the host compiler reads as a bridge call is stopped (its rule:
    the URL ends in /api/llm-bridge), on any host; a call to another path is
    not;
  - nothing on the step bypasses the stop: a request with an auth of its own
    keeps that auth and still stops (an httpx auth, a user and password pair,
    a callable, ``USE_CLIENT_DEFAULT``, a flow with a challenge round, on the
    async and the sync client; a flow that throws reaches the caller and a flow
    the stop ends is closed), and so does a step that takes bad answers itself
    (``ignore_bad_http_requests``);
  - the bridge token decides only the auth header: the stop is installed whether
    or not ``CINATRA_BRIDGE_TOKEN`` is set;
  - the error's text, and so every log line of the task runner, names only the
    escaped error code: the model's sentence reaches no log.

The last part of this file (cinatra#5686) loads raw flows through the loader
and runs the real ``ApiCallStep`` the load built: only a step whose url the flow
wrote in a host route's exact form (``{{CINATRA_BASE_URL}}/api/agents/passthrough``,
``{{CINATRA_BASE_URL}}/api/llm-bridge``) gets the bridge token and the context id
on that route; a step written with the literal base URL, with a template, or with
dot segments that resolve to the route gets no ``X-Cinatra-*`` header, from the
step patch or from the httpx send patch.

After that, a mounted flow is asked and answered through the runtime's own HTTP
app: each answer rebuilds the waiting flow from its stored text, and a step of
the rebuilt flow calls the host as the mounted step does, but only with the url
its flow was mounted with.

The model chain test (cinatra#5560) runs a made-up flow, start -> model step -> a second
step that uses the model step's answer -> end, through the same mounted app. It is
the flow-runtime half of "the run goes on with the tool's result", and it starts
from exact bytes, `{"answer":"vellith:hello"}`, which are also (1) the text the
core border proof's model answers (src/lib/__tests__/made-up-extension-border-proof.test.ts,
point `agent.model-step-tool-answer-is-stored-with-the-run`) and (2) the input and the
expected response body of the route test
src/app/api/llm-bridge/__tests__/declared-step-failure.test.ts (case "answers the
model's schema-shaped JSON as the response, byte for byte"), which runs the real POST
handler. Here those bytes are the host's answer to the model step's bridge call. Where
the halves meet: the core test ends at the model's answer and the run's stored result and
writes the flow runtime's last answer by hand; the route test turns the text into the
response; this test takes the response and runs the flow runtime from it. Not proven by
any of them: one single run through all of it, and the run token over HTTP.

The MapNode cases (cinatra#5571) mount a made-up flow that claims or saves each
row through passthrough and collects every answer, including a missed claim.
After it, a flow with a MapNode saves each contact of a list with one objects_save call
(cinatra#6464): one call per contact, three tries for a failing one, then a failed run.
"""

from __future__ import annotations

import asyncio
import json
import warnings
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple, Union

import pytest

pytest.importorskip("wayflowcore")

import httpx  # noqa: E402 — wayflowcore brings it

BRIDGE_TOKEN = "declared-failure-test-token"
FAILURE_MESSAGE = "The page could not be read: the site answered 404."
APP_BASE_URL = "http://cinatra-app.test:3000"
OTHER_BASE_URL = "http://cinatra-app.test:3001"
OWN_AUTH_ERROR = "own-auth-flow-failed-4737"  # a marker the tests search for
DECLARED_FAILURE = {
    "error": "The step answered a failure",
    "code": "STEP_DECLARED_FAILURE",
    "stepErrorCode": "read-failed",
}
STOPPED_TEXT = "The step answered the error code read-failed."


class _CountingBridge:
    """Stands in for the app: answers one fixed status and JSON body, counts.

    A test may set ``script`` instead: the answers in order, the last one
    repeating (an own auth's challenge round reads two answers).

    ``ApiCallStep`` builds its own ``httpx.AsyncClient()``; the fixture hands
    that client this transport, so the step's real client, auth hook and retry
    loop run unchanged and only the network is replaced.
    """

    def __init__(self) -> None:
        self.status = 200
        self.body: Union[Dict[str, Any], bytes] = {}
        self.script: List[Tuple[int, Union[Dict[str, Any], bytes]]] = []
        self.requests: List[httpx.Request] = []
        self.transport = httpx.MockTransport(self._answer)

    def _answer(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/agents/waiting-conversation":
            # cinatra#5989: the service's own call, never a step's. This host keeps nothing.
            return httpx.Response(404)
        request.read()
        self.requests.append(request)
        if self.script:
            status, body = self.script[min(len(self.requests), len(self.script)) - 1]
            return self._response(status, body)
        return self._response(self.status, self.body)

    @staticmethod
    def _response(status: int, body: Union[Dict[str, Any], bytes]) -> httpx.Response:
        """A JSON object is serialized by httpx; bytes are the answer's body exactly as given."""
        if isinstance(body, bytes):
            return httpx.Response(status, content=body, headers={"content-type": "application/json"})
        return httpx.Response(status, json=body)


@pytest.fixture
def bridge(monkeypatch: pytest.MonkeyPatch) -> Iterator[_CountingBridge]:
    counting = _CountingBridge()
    real_client = httpx.AsyncClient

    def client_on_the_counting_bridge(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = counting.transport
        return real_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", client_on_the_counting_bridge)
    yield counting


def _patch_loader(
    monkeypatch: pytest.MonkeyPatch,
    base_url: str,
    token: Optional[str] = BRIDGE_TOKEN,
    attest_key: Optional[str] = None,
) -> Any:
    """Apply the loader's ApiCallStep patch afresh against ``base_url``.

    ``token`` is the bridge token of the container's env, ``attest_key`` its
    signing key; None leaves either unset.
    """
    from wayflowcore.steps import ApiCallStep

    import agent_loader

    pristine = ApiCallStep._execute_request
    while getattr(pristine, "__cinatra_patched__", False):
        pristine = pristine.__wrapped__
    # monkeypatch restores whatever the class held before this test.
    monkeypatch.setattr(ApiCallStep, "_execute_request", pristine)

    if token is None:
        monkeypatch.delenv("CINATRA_BRIDGE_TOKEN", raising=False)
    else:
        monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", token)
    monkeypatch.setenv("CINATRA_BASE_URL", base_url)
    if attest_key is None:
        monkeypatch.delenv("CINATRA_CONTEXT_ATTEST_KEY", raising=False)
    else:
        monkeypatch.setenv("CINATRA_CONTEXT_ATTEST_KEY", attest_key)

    agent_loader._patch_api_call_step_bridge_token()
    assert getattr(ApiCallStep._execute_request, "__cinatra_patched__", False)
    return ApiCallStep


def _make_step(
    api_call_step: Any,
    path: str = "/api/llm-bridge",
    base_url: str = APP_BASE_URL,
    **step_kwargs: Any,
) -> Any:
    import agent_loader

    step = api_call_step(
        url=f"{base_url}{path}",
        method="POST",
        data={
            "system": "Read the page.",
            "user": "page 42",
            "completed_error_codes": ["reread_failed"],
        },
        allow_insecure_http=True,
        store_response=True,
        **step_kwargs,
    )
    # As the loader records it for a node written `{{CINATRA_BASE_URL}}<path>`
    # (cinatra#5686); a step on another base URL records none.
    agent_loader._record_written_url(step, "{{CINATRA_BASE_URL}}" + path)
    return step


def _run_step(
    api_call_step: Any,
    path: str = "/api/llm-bridge",
    base_url: str = APP_BASE_URL,
    **step_kwargs: Any,
) -> Any:
    return _visit(_make_step(api_call_step, path, base_url, **step_kwargs))


def _visit(step: Any) -> Any:
    """One visit of the step object: a flow that comes back to a step runs the same object again."""
    with warnings.catch_warnings():
        # WayFlow warns about allow_insecure_http; the test host is plain http.
        warnings.simplefilter("ignore")
        return asyncio.run(step._invoke_step_async({}, None))


WRITTEN_PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough"
FILLED_PASSTHROUGH = APP_BASE_URL + "/api/agents/passthrough"

STEP_CODE = "passthrough_step_arguments_invalid"
STEP_ERROR = "The tool does not accept the arguments of this call."
STEP_REFUSAL = json.dumps({"error": STEP_ERROR, "code": STEP_CODE})
OTHER_PASSTHROUGH = "https://other.test/api/agents/passthrough"


@pytest.mark.parametrize(
    "body, method, status, written, token, expected_url",
    [
        (STEP_REFUSAL, "POST", 403, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, WRITTEN_PASSTHROUGH),
        (STEP_REFUSAL.replace(STEP_CODE, "unknown"), "POST", 403, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        (STEP_REFUSAL.replace(STEP_ERROR, "The run's tool call was refused."), "POST", 403, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        (STEP_REFUSAL[:-1] + ',"extra":true}', "POST", 403, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        ("{broken}", "POST", 403, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        (STEP_REFUSAL.replace(",", ",\n"), "POST", 403, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        (STEP_REFUSAL, "GET", 403, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        (STEP_REFUSAL, "POST", 404, WRITTEN_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        (STEP_REFUSAL, "POST", 403, OTHER_PASSTHROUGH, BRIDGE_TOKEN, OTHER_PASSTHROUGH),
        (STEP_REFUSAL, "POST", 403, FILLED_PASSTHROUGH, BRIDGE_TOKEN, FILLED_PASSTHROUGH),
        (STEP_REFUSAL, "POST", 403, WRITTEN_PASSTHROUGH, None, FILLED_PASSTHROUGH),
        (STEP_REFUSAL, "POST", 403, "{{CINATRA_BASE_URL}}/api/llm-bridge", BRIDGE_TOKEN, APP_BASE_URL + "/api/llm-bridge"),
    ],
)
def test_only_internal_passthrough_refusal_names_the_written_url(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge,
    body: str, method: str, status: int, written: str, token: Optional[str], expected_url: str,
) -> None:
    import agent_loader

    bridge.status = status
    bridge.body = body.encode()
    step_class = _patch_loader(monkeypatch, APP_BASE_URL, token)
    step = step_class(
        url=written.replace("{{CINATRA_BASE_URL}}", APP_BASE_URL),
        method=method, allow_insecure_http=True,
    )
    agent_loader._record_written_url(step, written)
    with pytest.raises(RuntimeError) as raised:
        asyncio.run(step._invoke_step_async({}, None))
    assert str(raised.value) == f"error executing {method} request to {expected_url}: {status}, {body}"


def test_passthrough_step_can_take_its_own_403(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 403
    bridge.body = STEP_REFUSAL.encode()
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    _run_step(step_class, path="/api/agents/passthrough", ignore_bad_http_requests=True)
    assert bridge.requests


def test_declared_failure_is_requested_once_and_ends_with_the_bridge_sentence(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 422
    bridge.body = {
        "error": "The step answered a failure",
        "code": "STEP_DECLARED_FAILURE",
        "stepErrorCode": "read-failed",
        "message": FAILURE_MESSAGE,
    }
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 1, "a step that answered a failure is not asked again"
    # The sentence travels as data; the error's text names only the code.
    assert raised.value.sentence == FAILURE_MESSAGE
    assert raised.value.step_error_code == "read-failed"
    assert str(raised.value) == "The step answered the error code read-failed."
    sent = bridge.requests[0]
    assert sent.url.path == "/api/llm-bridge"
    assert sent.headers.get("X-Cinatra-Bridge-Token") == BRIDGE_TOKEN
    assert json.loads(sent.content)["completed_error_codes"] == ["reread_failed"]


def test_declared_failure_without_a_message_names_the_step_code(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 422
    bridge.body = {"code": "STEP_DECLARED_FAILURE", "stepErrorCode": "call_failed"}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 1
    assert str(raised.value) == "The step answered the error code call_failed."


@pytest.mark.parametrize(
    ("message", "said"),
    [
        (
            'The step stopped: its answer does not fit the declared output "items": items[0] is an entry without any field.',
            'The step stopped: its answer does not fit the declared output "items": items[0] is an entry without any field.',
        ),
        ("one\nline \x1b[31m\u00e9" + "x" * 2000, ("one?line ?[31m?" + "x" * 2000)[:1000]),
        (None, "The step's answer does not hold the outputs the step declares."),
    ],
    ids=["the bridge's sentence", "one bounded line", "no sentence"],
)
@pytest.mark.parametrize("takes_bad_answers", [False, True])
def test_an_answer_without_the_declared_outputs_is_requested_once_and_named(
    monkeypatch: pytest.MonkeyPatch,
    bridge: _CountingBridge,
    message: Optional[str],
    said: str,
    takes_bad_answers: bool,
) -> None:
    """cinatra#7092: without its own stop the model would be asked three times,
    and the run would end with the raw ``error executing POST request`` text."""
    bridge.status = 422
    bridge.body = {"error": "x", "code": "STEP_OUTPUT_MISMATCH", "message": message}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class, ignore_bad_http_requests=takes_bad_answers)

    assert len(bridge.requests) == 1
    assert str(raised.value) == said


@pytest.mark.parametrize(
    ("status", "body"),
    [
        (422, {"error": "Invalid request body"}),
        (500, {"code": "STEP_OUTPUT_MISMATCH", "message": "wrong status"}),
        (422, {"code": "SOMETHING_ELSE", "message": "not a step failure"}),
        (500, {"error": "Internal error"}),
        (503, {"code": "STEP_DECLARED_FAILURE", "message": "wrong status"}),
    ],
)
def test_every_other_failed_answer_keeps_three_tries(
    monkeypatch: pytest.MonkeyPatch,
    bridge: _CountingBridge,
    status: int,
    body: Dict[str, Any],
) -> None:
    bridge.status = status
    bridge.body = body
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 3
    assert str(raised.value).startswith("error executing POST request to ")


def test_wayflows_own_retries_carry_one_step_call_id_and_the_next_visit_another(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    """cinatra#6469: the real step's three tries of one visit send one signed id;
    a second visit of the same step sends another one."""
    from types import MappingProxyType

    import agent_loader

    bridge.status = 500
    bridge.body = {"error": "busy"}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL, attest_key="step-call-test-key")
    source = {name: "a" * 64 for name in ("sourceSha256", "executedSourceSha256", "declarationSourceSha256")}
    resets = [
        (var, var.set(value))
        for var, value in (
            (agent_loader._WAYFLOW_CONTEXT_ID, "ctx-step-call"),
            (agent_loader._WAYFLOW_EXECUTION_ATTEMPT, "attempt-step-call"),
            (agent_loader._WAYFLOW_EXECUTED_SOURCE, MappingProxyType(source)),
        )
    ]
    step = _make_step(step_class)
    try:
        for _ in range(2):
            with pytest.raises(RuntimeError):
                _visit(step)
    finally:
        for var, token in resets:
            var.reset(token)
    sent = [
        (r.headers.get("x-cinatra-step-call"), r.headers.get("x-cinatra-step-call-attestation"))
        for r in bridge.requests
    ]
    assert len(sent) == 6 and all(call and signed for call, signed in sent)
    assert len(set(sent[:3])) == 1, "the tries of one visit are one step call"
    assert len(set(sent[3:])) == 1
    assert sent[0][0] != sent[3][0], "another visit is another step call"


def test_the_stop_covers_a_bridge_call_to_any_host(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 422
    bridge.body = {"code": "STEP_DECLARED_FAILURE", "stepErrorCode": "read-failed"}
    # CINATRA_BASE_URL names another port: the call gets no bridge token, but
    # the compiler reads it as a bridge call, so the stop still holds.
    step_class = _patch_loader(monkeypatch, OTHER_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 1
    assert "X-Cinatra-Bridge-Token" not in bridge.requests[0].headers
    assert str(raised.value) == "The step answered the error code read-failed."


@pytest.mark.parametrize(
    "path",
    [
        "/prefix/api/llm-bridge",
        "/other?next=/api/llm-bridge",
    ],
)
def test_the_stop_covers_every_url_the_compiler_reads_as_a_bridge_call(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge, path: str
) -> None:
    bridge.status = 422
    bridge.body = {"code": "STEP_DECLARED_FAILURE", "stepErrorCode": "read-failed"}
    # Not the exact bridge path, but the URL ends in it: the compiler's rule.
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class, path)

    assert len(bridge.requests) == 1
    assert str(raised.value) == "The step answered the error code read-failed."


@pytest.mark.parametrize(
    "path",
    [
        "/api/llm-bridge-shadow",
        "/api/llm-bridge/more",
        "/api/llm-bridge?step=1",
    ],
)
def test_a_url_the_compiler_does_not_read_as_a_bridge_call_keeps_three_tries(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge, path: str
) -> None:
    bridge.status = 422
    bridge.body = {"code": "STEP_DECLARED_FAILURE", "stepErrorCode": "read-failed"}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class, path)

    assert len(bridge.requests) == 3
    assert str(raised.value).startswith("error executing POST request to ")


def test_a_step_that_takes_bad_answers_itself_still_stops(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 422
    bridge.body = {"code": "STEP_DECLARED_FAILURE", "stepErrorCode": "read-failed"}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class, ignore_bad_http_requests=True)

    assert len(bridge.requests) == 1
    assert str(raised.value) == "The step answered the error code read-failed."


def _own_auth_first(monkeypatch: pytest.MonkeyPatch, step_class: Any, auth: Any) -> None:
    """Hand the patched call a request that carries an auth of its own."""
    patched = step_class._execute_request

    async def with_own_auth(self: Any, request: Dict[str, Any]) -> Any:
        request["auth"] = auth
        return await patched(self, request)

    monkeypatch.setattr(step_class, "_execute_request", with_own_auth)


def _set_header(request: httpx.Request) -> httpx.Request:
    request.headers["X-Own-Auth"] = "callable"
    return request


@pytest.mark.parametrize(
    ("auth", "header", "value"),
    [
        (httpx.BasicAuth("user", "pass"), "Authorization", "Basic dXNlcjpwYXNz"),
        (("user", "pass"), "Authorization", "Basic dXNlcjpwYXNz"),
        (_set_header, "X-Own-Auth", "callable"),
    ],
)
def test_a_request_with_its_own_auth_keeps_it_and_still_stops(
    monkeypatch: pytest.MonkeyPatch,
    bridge: _CountingBridge,
    auth: Any,
    header: str,
    value: str,
) -> None:
    bridge.status = 422
    bridge.body = {"code": "STEP_DECLARED_FAILURE", "stepErrorCode": "read-failed"}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    _own_auth_first(monkeypatch, step_class, auth)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 1
    assert bridge.requests[0].headers.get(header) == value
    assert str(raised.value) == "The step answered the error code read-failed."


def test_an_own_auth_of_another_kind_is_refused_before_it_is_sent(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 200
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    _own_auth_first(monkeypatch, step_class, 42)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert bridge.requests == []
    assert "refused before it is sent" in str(raised.value)


@pytest.mark.parametrize("auth", [httpx.USE_CLIENT_DEFAULT, None], ids=["USE_CLIENT_DEFAULT", "None"])
def test_a_request_with_no_own_auth_in_either_spelling_still_stops(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge, auth: Any
) -> None:
    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    _own_auth_first(monkeypatch, step_class, auth)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 1
    assert "Authorization" not in bridge.requests[0].headers
    assert str(raised.value) == STOPPED_TEXT


class _ChallengeAuth(httpx.Auth):
    """An own auth with a challenge round: a 401 answer gets a SECOND request, a copy
    that carries the credential (the first request object stays as it was sent)."""

    def auth_flow(self, request: httpx.Request) -> Iterator[httpx.Request]:
        response = yield request
        if response.status_code == 401:
            second = httpx.Request(
                request.method, request.url, headers=request.headers, content=request.content
            )
            second.headers["Authorization"] = "Bearer second"
            yield second


def test_an_own_auth_challenge_round_sends_both_requests_and_the_stop_reads_the_second_answer(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.script = [(401, {"error": "Unauthorized"}), (422, dict(DECLARED_FAILURE))]
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    _own_auth_first(monkeypatch, step_class, _ChallengeAuth())

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 2
    assert "Authorization" not in bridge.requests[0].headers
    assert bridge.requests[1].headers.get("Authorization") == "Bearer second"
    assert str(raised.value) == STOPPED_TEXT


def test_an_own_auth_challenge_round_that_succeeds_returns_the_answer(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.script = [(401, {"error": "Unauthorized"}), (200, {"title": "Hello"})]
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    _own_auth_first(monkeypatch, step_class, _ChallengeAuth())

    result = _run_step(step_class)

    assert len(bridge.requests) == 2
    assert bridge.requests[1].headers.get("Authorization") == "Bearer second"
    assert json.loads(result.outputs[step_class.HTTP_RESPONSE]) == {"title": "Hello"}


class _BrokenAuth(httpx.Auth):
    """An own auth whose flow throws, before its first request or after its first answer."""

    def __init__(self, after_first_answer: bool) -> None:
        self.after_first_answer = after_first_answer

    def auth_flow(self, request: httpx.Request) -> Iterator[httpx.Request]:
        if not self.after_first_answer:
            raise RuntimeError(OWN_AUTH_ERROR)
        yield request
        raise RuntimeError(OWN_AUTH_ERROR)


@pytest.mark.parametrize(
    ("after_first_answer", "sent"),
    [(False, 0), (True, 1)],
    ids=["before the first request", "after the first answer"],
)
def test_an_own_auth_flow_that_throws_reaches_the_caller_and_is_no_declared_failure(
    monkeypatch: pytest.MonkeyPatch,
    bridge: _CountingBridge,
    after_first_answer: bool,
    sent: int,
) -> None:
    bridge.status = 200
    bridge.body = {"title": "Hello"}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    _own_auth_first(monkeypatch, step_class, _BrokenAuth(after_first_answer))

    with pytest.raises(Exception) as raised:
        _run_step(step_class)

    import agent_loader

    assert OWN_AUTH_ERROR in str(raised.value)
    assert not isinstance(raised.value, agent_loader.StepDeclaredFailureError)
    assert len(bridge.requests) == sent


class _TrackedAuth(httpx.Auth):
    """An own auth that records that its flow ended, so a closed flow can be read."""

    def __init__(self) -> None:
        self.ended: List[str] = []

    def sync_auth_flow(self, request: httpx.Request) -> Iterator[httpx.Request]:
        try:
            yield request
        finally:
            self.ended.append("sync")

    async def async_auth_flow(self, request: httpx.Request) -> Any:
        try:
            yield request
        finally:
            self.ended.append("async")


def test_an_own_auth_flow_is_closed_when_the_stop_ends_the_step(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)
    own = _TrackedAuth()
    _own_auth_first(monkeypatch, step_class, own)
    step = _make_step(step_class)

    async def drive() -> List[str]:
        # Read the own flow INSIDE the loop, as the step's error leaves it: a flow
        # left to the garbage collector would still be open here (its cleanup would
        # run only when the loop shuts down its async generators).
        try:
            await step._invoke_step_async({}, None)
        except RuntimeError as failure:
            assert str(failure) == STOPPED_TEXT
            return list(own.ended)
        raise AssertionError("the step did not fail")

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        assert asyncio.run(drive()) == ["async"]
    assert len(bridge.requests) == 1


# ---------------------------------------------------------------------------
# The sync client. The hook serves both clients: httpx calls sync_auth_flow on
# an httpx.Client. These tests build the hook as the loader does and drive a
# real httpx.Client over the same counting transport (no ApiCallStep needed).
# ---------------------------------------------------------------------------


def _sync_call(bridge: _CountingBridge, own_auth: Any) -> httpx.Response:
    import agent_loader

    hook = agent_loader._step_declared_failure_auth(own_auth)
    with httpx.Client(transport=bridge.transport) as client:
        return client.post(f"{APP_BASE_URL}/api/llm-bridge", json={}, auth=hook)


def test_the_sync_flow_stops_at_a_declared_failure(bridge: _CountingBridge) -> None:
    import agent_loader

    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)

    with pytest.raises(agent_loader._StepDeclaredFailureAnswer) as raised:
        _sync_call(bridge, None)

    assert len(bridge.requests) == 1
    assert isinstance(raised.value.failure, agent_loader.StepDeclaredFailureError)
    assert str(raised.value.failure) == STOPPED_TEXT


def test_the_sync_flow_passes_another_answer_on(bridge: _CountingBridge) -> None:
    bridge.status = 422
    bridge.body = {"error": "Invalid request body"}

    response = _sync_call(bridge, None)

    assert response.status_code == 422
    assert len(bridge.requests) == 1


@pytest.mark.parametrize(
    ("auth", "header", "value"),
    [
        (httpx.BasicAuth("user", "pass"), "Authorization", "Basic dXNlcjpwYXNz"),
        (("user", "pass"), "Authorization", "Basic dXNlcjpwYXNz"),
        (_set_header, "X-Own-Auth", "callable"),
    ],
)
def test_the_sync_flow_keeps_an_own_auth_and_still_stops(
    bridge: _CountingBridge, auth: Any, header: str, value: str
) -> None:
    import agent_loader

    bridge.status = 200
    bridge.body = {"title": "Hello"}
    assert _sync_call(bridge, auth).status_code == 200
    assert bridge.requests[0].headers.get(header) == value

    bridge.requests.clear()
    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    with pytest.raises(agent_loader._StepDeclaredFailureAnswer):
        _sync_call(bridge, auth)
    assert len(bridge.requests) == 1
    assert bridge.requests[0].headers.get(header) == value


def test_the_sync_flow_runs_an_own_auth_challenge_round_and_stops_at_the_second_answer(
    bridge: _CountingBridge,
) -> None:
    import agent_loader

    bridge.script = [(401, {"error": "Unauthorized"}), (422, dict(DECLARED_FAILURE))]

    with pytest.raises(agent_loader._StepDeclaredFailureAnswer):
        _sync_call(bridge, _ChallengeAuth())

    assert len(bridge.requests) == 2
    assert bridge.requests[1].headers.get("Authorization") == "Bearer second"


@pytest.mark.parametrize(
    ("after_first_answer", "sent"),
    [(False, 0), (True, 1)],
    ids=["before the first request", "after the first answer"],
)
def test_the_sync_flow_lets_an_own_auth_error_through_unchanged(
    bridge: _CountingBridge, after_first_answer: bool, sent: int
) -> None:
    bridge.status = 200
    bridge.body = {"title": "Hello"}

    with pytest.raises(RuntimeError, match=OWN_AUTH_ERROR):
        _sync_call(bridge, _BrokenAuth(after_first_answer))

    assert len(bridge.requests) == sent


def test_the_sync_flow_closes_an_own_auth_flow_when_it_stops(bridge: _CountingBridge) -> None:
    import agent_loader

    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    own = _TrackedAuth()

    try:
        _sync_call(bridge, own)
    except agent_loader._StepDeclaredFailureAnswer:
        # Read as the stop's error leaves the client call: a flow left to the
        # garbage collector would still be open while the error is in flight.
        ended_with_the_error_in_flight = list(own.ended)
    else:
        raise AssertionError("the call did not stop")

    assert ended_with_the_error_in_flight == ["sync"]


# ---------------------------------------------------------------------------
# The bridge token decides only the auth header the wrapper adds: the stop is
# installed whether or not CINATRA_BRIDGE_TOKEN is set.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("base_url", [APP_BASE_URL, OTHER_BASE_URL], ids=["app host", "another host"])
def test_the_stop_holds_when_no_bridge_token_is_set(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge, base_url: str
) -> None:
    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    step_class = _patch_loader(monkeypatch, APP_BASE_URL, token=None)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class, base_url=base_url)

    assert len(bridge.requests) == 1
    # No token, so the wrapper adds no auth header (or any other X-Cinatra-* one).
    assert not [h for h in bridge.requests[0].headers if h.lower().startswith("x-cinatra-")]
    assert str(raised.value) == STOPPED_TEXT


def test_with_no_bridge_token_an_own_auth_is_kept_and_the_stop_holds(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    step_class = _patch_loader(monkeypatch, APP_BASE_URL, token=None)
    _own_auth_first(monkeypatch, step_class, httpx.BasicAuth("user", "pass"))

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    assert len(bridge.requests) == 1
    assert bridge.requests[0].headers.get("Authorization") == "Basic dXNlcjpwYXNz"
    assert str(raised.value) == STOPPED_TEXT


def test_with_no_bridge_token_a_call_the_compiler_does_not_read_as_a_bridge_call_keeps_three_tries(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    step_class = _patch_loader(monkeypatch, APP_BASE_URL, token=None)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class, "/api/llm-bridge-shadow")

    assert len(bridge.requests) == 3
    assert str(raised.value).startswith("error executing POST request to ")


def test_with_no_bridge_token_a_successful_answer_is_unchanged(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 200
    bridge.body = {"title": "Hello", "error": {"code": "", "message": ""}}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL, token=None)

    result = _run_step(step_class)

    assert len(bridge.requests) == 1
    assert json.loads(result.outputs[step_class.HTTP_RESPONSE]) == bridge.body


def test_a_patch_made_with_no_token_gives_way_to_a_later_patch_with_the_token(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    import agent_loader

    bridge.status = 422
    bridge.body = dict(DECLARED_FAILURE)
    step_class = _patch_loader(monkeypatch, APP_BASE_URL, token=None)
    without_token = step_class._execute_request

    monkeypatch.setenv("CINATRA_BRIDGE_TOKEN", BRIDGE_TOKEN)
    agent_loader._patch_api_call_step_bridge_token()
    with_token = step_class._execute_request

    # Replaced over the same original, not chained on top of the first wrapper.
    assert with_token is not without_token
    assert with_token.__wrapped__ is without_token.__wrapped__
    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)
    assert len(bridge.requests) == 1
    assert bridge.requests[0].headers.get("X-Cinatra-Bridge-Token") == BRIDGE_TOKEN
    assert str(raised.value) == STOPPED_TEXT

    # A later call with the token unset leaves the wrapper that holds the token alone.
    monkeypatch.delenv("CINATRA_BRIDGE_TOKEN")
    agent_loader._patch_api_call_step_bridge_token()
    assert step_class._execute_request is with_token


def test_the_model_sentence_reaches_no_log_line(
    monkeypatch: pytest.MonkeyPatch,
    bridge: _CountingBridge,
    capsys: pytest.CaptureFixture[str],
) -> None:
    secret = "LIVE-4220-SECRET-token-9f8e7d6c5b4a"  # a marker, not key-shaped
    sentence = (
        "The page could not be read.\n"
        "[agent_loader] _patched_run_task EXCEPTION task=forged: FORGED-LINE-4220\r\n"
        f"\x1b[31mCOLOUR-MARK-4220\x00nul\x07bell\x7fdel key={secret}"
    )
    bridge.status = 422
    bridge.body = {
        "code": "STEP_DECLARED_FAILURE",
        "stepErrorCode": "read-failed\r\nforged\x1b\x7f",
        "message": sentence,
    }
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    with pytest.raises(RuntimeError) as raised:
        _run_step(step_class)

    import agent_loader

    failure = raised.value
    assert isinstance(failure, agent_loader.StepDeclaredFailureError)
    # The bounded sentence is still handed on, as data.
    assert failure.sentence == sentence.strip()
    assert len(bridge.requests) == 1

    # The task runner's two log sites print the error and its traceback.
    capsys.readouterr()  # drop the patch's own start-up lines
    agent_loader._print_task_exception("EXCEPTION", "task-4220", failure)
    agent_loader._print_task_exception("OUTER EXCEPTION", "task-4220", failure)
    logged = capsys.readouterr().out

    for text in (logged, str(failure), repr(failure)):
        assert secret not in text
        assert "COLOUR-MARK-4220" not in text and "FORGED-LINE-4220" not in text
        assert "could not be read" not in text
        assert not any(c in text for c in ("\r", "\x00", "\x07", "\x1b", "\x7f"))
    assert "task=forged" not in logged
    # Only the escaped code is named, on the log line itself.
    shown = "read-failed\\r\\nforged\\u001b\\u007f"
    assert str(failure) == f"The step answered the error code {shown}."
    assert "\n" not in str(failure) and "\n" not in repr(failure)
    first = logged.splitlines()[0]
    assert first == (
        "[agent_loader] _patched_run_task EXCEPTION task=task-4220: "
        f"The step answered the error code {shown}."
    )


def test_a_successful_answer_is_unchanged(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    bridge.status = 200
    bridge.body = {"title": "Hello", "error": {"code": "", "message": ""}}
    step_class = _patch_loader(monkeypatch, APP_BASE_URL)

    result = _run_step(step_class)

    assert len(bridge.requests) == 1
    assert result.outputs[step_class.HTTP_STATUS_CODE] == 200
    assert json.loads(result.outputs[step_class.HTTP_RESPONSE]) == bridge.body


# ---------------------------------------------------------------------------
# cinatra#5686: the run credentials of a host route go only to a step whose url
# the flow WROTE in that route's exact form. Each case that sends a call loads
# a raw flow through the loader's own `_load_flow_text` (the base URL fill, then
# the pinned AgentSpecLoader) and runs the ApiCallSteps the load built, with both
# production patches on: the ApiCallStep patch and the httpx.AsyncClient.send
# patch.
# ---------------------------------------------------------------------------

CONTEXT_ID = "passthrough-written-url-ctx-5686"
BASE = "{{CINATRA_BASE_URL}}"


def _patch_both(monkeypatch: pytest.MonkeyPatch, attest_key: Optional[str] = None) -> Any:
    """Apply the ApiCallStep patch and the httpx send patch against APP_BASE_URL."""
    import agent_loader

    step_class = _patch_loader(monkeypatch, APP_BASE_URL, attest_key=attest_key)
    # The `bridge` fixture put a factory in place of httpx.AsyncClient; the send
    # patch wraps the real class, whose instances that factory returns.
    real_client = httpx._client.AsyncClient
    pristine_send = real_client.send
    while getattr(pristine_send, "__cinatra_patched__", False):
        pristine_send = pristine_send.__wrapped__
    monkeypatch.setattr(real_client, "send", pristine_send)
    factory = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", real_client)
    agent_loader._patch_a2a_agent_bridge_token()
    monkeypatch.setattr(httpx, "AsyncClient", factory)
    assert getattr(real_client.send, "__cinatra_patched__", False)
    return step_class


def _api_node(url: str, inputs: List[Dict[str, str]], name: str = "Call") -> Dict[str, Any]:
    """An ApiNode with the id `call`, in the shape of a pinned flow's step."""
    return {
        "component_type": "ApiNode",
        "id": "call",
        "name": name,
        "url": url,
        "http_method": "POST",
        "data": {"tool": "noop", "agent_run_id": "run-5686"},
        "inputs": inputs,
        "outputs": [{"title": "http_response", "type": "string"}],
    }


def _flow(fid: str, middle: Dict[str, Dict[str, Any]], inputs: List[str] = ()) -> Dict[str, Any]:
    """A flow `start -> <middle components, in order> -> end`, each component in
    the flow's `$referenced_components`, as a compiled flow has them."""
    props = [{"title": name, "type": "string"} for name in inputs]
    order = [fid + "-s", *middle, fid + "-e"]
    return {
        "component_type": "Flow",
        "id": fid,
        "name": fid,
        "inputs": props,
        "start_node": {"$component_ref": order[0]},
        "nodes": [{"$component_ref": n} for n in order],
        "control_flow_connections": [
            {"component_type": "ControlFlowEdge", "name": f"{a}>{b}",
             "from_node": {"$component_ref": a}, "to_node": {"$component_ref": b}}
            for a, b in zip(order, order[1:])
        ],
        "data_flow_connections": [
            {"component_type": "DataFlowEdge", "name": f"in-{name}",
             "source_node": {"$component_ref": order[0]}, "source_output": name,
             "destination_node": {"$component_ref": ref}, "destination_input": name}
            for name in inputs
            for ref in middle
        ],
        "$referenced_components": {
            order[0]: {"component_type": "StartNode", "id": order[0], "name": "S", "inputs": props},
            **middle,
            order[-1]: {"component_type": "EndNode", "id": order[-1], "name": "E", "outputs": []},
        },
    }


def _flow_doc(url: str, inputs: List[str] = ()) -> Dict[str, Any]:
    """A raw flow whose one ApiNode writes `url`."""
    props = [{"title": name, "type": "string"} for name in inputs]
    return dict(_flow("written-url-5686", {"call": _api_node(url, props)}, inputs), agentspec_version="26.1.0")


def _in_subflow(inner: Dict[str, Any], before: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """A flow that runs `inner` as the inline `subflow` of a FlowNode, after the
    optional top-level component `before`."""
    middle = {before["id"]: before} if before is not None else {}
    middle["sub"] = {"component_type": "FlowNode", "id": "sub", "name": "Sub", "subflow": inner,
                     "inputs": [], "outputs": []}
    return dict(_flow("outer-5686", middle), agentspec_version="26.1.0")


def _api_steps(flow: Any) -> List[Any]:
    """Every ApiCallStep of a loaded flow and of its subflows, each once."""
    from wayflowcore.steps import ApiCallStep

    found: List[Any] = []
    for step in flow.steps.values():
        if isinstance(step, ApiCallStep):
            found.append(step)
        elif getattr(step, "flow", None) is not None:
            found.extend(_api_steps(step.flow))
    return [s for i, s in enumerate(found) if all(s is not t for t in found[:i])]


def _send(written: Any, inputs: Optional[Dict[str, str]] = None) -> int:
    """Load a flow (`written` is a url or a flow document) through the loader and
    run each of its ApiCallSteps once in a task that has a context id; return
    how many ran."""
    from wayflowcore.agentspec import AgentSpecLoader

    import agent_loader

    inputs = inputs or {}
    doc = _flow_doc(written, list(inputs)) if isinstance(written, str) else written
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        flow, _ = agent_loader._load_flow_text(AgentSpecLoader(), json.dumps(doc))
        steps = _api_steps(flow)
        mark = agent_loader._WAYFLOW_CONTEXT_ID.set(CONTEXT_ID)
        try:
            for step in steps:
                asyncio.run(step._invoke_step_async(inputs, None))
        finally:
            agent_loader._WAYFLOW_CONTEXT_ID.reset(mark)
    return len(steps)


def _cinatra_headers(request: httpx.Request) -> List[str]:
    return sorted(h for h in request.headers if h.lower().startswith("x-cinatra-"))


@pytest.mark.parametrize(
    ("written", "path"),
    [
        (BASE + "/api/agents/passthrough", "/api/agents/passthrough"),
        (BASE + "/api/llm-bridge", "/api/llm-bridge"),
    ],
    ids=["passthrough", "llm-bridge"],
)
def test_a_step_written_in_the_exact_form_gets_the_token_and_the_context_id(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge, written: str, path: str
) -> None:
    _patch_both(monkeypatch)

    _send(written)

    assert len(bridge.requests) == 1
    sent = bridge.requests[0]
    assert str(sent.url) == APP_BASE_URL + path
    assert sent.headers.get("X-Cinatra-Bridge-Token") == BRIDGE_TOKEN
    assert sent.headers.get("X-Cinatra-A2A-Context-Id") == CONTEXT_ID


@pytest.mark.parametrize(
    ("written", "inputs", "sent_path"),
    [
        # The configured base URL written as a literal, not the placeholder.
        (APP_BASE_URL + "/api/agents/passthrough", {}, "/api/agents/passthrough"),
        (APP_BASE_URL + "/api/llm-bridge", {}, "/api/llm-bridge"),
        # A template that renders to the passthrough path.
        (BASE + "/api/{{ segment }}/passthrough", {"segment": "agents"}, "/api/agents/passthrough"),
        # Dot segments the HTTP client resolves to the passthrough path.
        (BASE + "/api/agents/llm-bridge/../passthrough", {}, "/api/agents/passthrough"),
        (BASE + "/api/llm-bridge/../agents/passthrough", {}, "/api/agents/passthrough"),
        (BASE + "/api/agents/passthrough/", {}, "/api/agents/passthrough/"),
    ],
    ids=[
        "literal base url, passthrough",
        "literal base url, llm bridge",
        "template renders the path",
        "dot segments after llm-bridge",
        "dot segments from the bridge path",
        "trailing slash",
    ],
)
def test_a_step_written_in_any_other_form_gets_no_cinatra_header(
    monkeypatch: pytest.MonkeyPatch,
    bridge: _CountingBridge,
    written: str,
    inputs: Dict[str, str],
    sent_path: str,
) -> None:
    _patch_both(monkeypatch)

    _send(written, inputs)

    assert len(bridge.requests) == 1
    sent = bridge.requests[0]
    # The call does reach the route's address, sent as an ordinary call.
    assert sent.url.path == sent_path
    assert _cinatra_headers(sent) == []


def test_a_step_on_another_host_path_keeps_the_bridge_token(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    _patch_both(monkeypatch)

    _send(BASE + "/api/oas-lint/scan-all")

    assert len(bridge.requests) == 1
    assert _cinatra_headers(bridge.requests[0]) == ["x-cinatra-bridge-token"]


def test_after_a_withheld_call_the_next_passthrough_step_gets_the_token_again(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    _patch_both(monkeypatch)

    _send(BASE + "/api/{{ segment }}/passthrough", {"segment": "agents"})
    _send(BASE + "/api/agents/passthrough")

    assert len(bridge.requests) == 2
    assert _cinatra_headers(bridge.requests[0]) == []
    assert bridge.requests[1].headers.get("X-Cinatra-Bridge-Token") == BRIDGE_TOKEN
    assert bridge.requests[1].headers.get("X-Cinatra-A2A-Context-Id") == CONTEXT_ID


def test_the_loaders_passthrough_form_is_the_exact_template_url() -> None:
    import agent_loader

    assert agent_loader.HOST_PASSTHROUGH_URL == "{{CINATRA_BASE_URL}}/api/agents/passthrough"


def test_a_lookalike_inside_a_steps_payload_does_not_take_its_credentials(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    # The step's `data` and `metadata` carry an object shaped like an ApiNode
    # with the same id and another url; payload is never read as a component.
    lookalike = _api_node(APP_BASE_URL + "/api/other", [], name="Lookalike")
    doc = _flow_doc(BASE + "/api/agents/passthrough")
    step = doc["$referenced_components"]["call"]
    step["data"]["embedded"] = lookalike
    step["metadata"] = {"note": lookalike}
    _patch_both(monkeypatch)

    _send(doc)

    assert len(bridge.requests) == 1
    assert bridge.requests[0].headers.get("X-Cinatra-Bridge-Token") == BRIDGE_TOKEN
    assert bridge.requests[0].headers.get("X-Cinatra-A2A-Context-Id") == CONTEXT_ID


def test_a_step_in_a_subflow_is_read_by_its_written_url(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    # The step sits in the subflow's `$referenced_components`, under a FlowNode.
    _patch_both(monkeypatch)

    assert _send(_in_subflow(_flow("inner-5686", {"call": _api_node(BASE + "/api/agents/passthrough", [])}))) == 1

    assert bridge.requests[0].headers.get("X-Cinatra-Bridge-Token") == BRIDGE_TOKEN
    assert bridge.requests[0].headers.get("X-Cinatra-A2A-Context-Id") == CONTEXT_ID


def test_two_steps_with_one_id_and_different_urls_get_no_cinatra_header(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    # One step written in the exact form at the top, one with the literal base
    # URL in a subflow, both with the id `call` (under two reference names: the
    # spec loader refuses one name at two levels).
    exact = _api_node(BASE + "/api/agents/passthrough", [])
    literal = _api_node(APP_BASE_URL + "/api/agents/passthrough", [], name="Literal")
    _patch_both(monkeypatch)

    ran = _send(_in_subflow(_flow("inner-5686", {"call-literal": literal}), before=exact))

    assert ran >= 1
    assert len(bridge.requests) == ran
    assert all(_cinatra_headers(sent) == [] for sent in bridge.requests)


# ---------------------------------------------------------------------------
# A step that runs after an answered question. The server stores a waiting
# conversation as text and builds its whole flow again from that text for every
# answer. These tests mount a flow from disk with `build_parent_app` and drive
# it with `message/send`, as the host does; only the host's answer is replaced.
# ---------------------------------------------------------------------------

ATTEST_KEY = "resumed-step-test-key"
PASSTHROUGH = BASE + "/api/agents/passthrough"
LLM_BRIDGE = BASE + "/api/llm-bridge"
CONTEXT_FINALIZE = BASE + "/api/context-finalize"
ROUTE_HEADERS = ["x-cinatra-a2a-context-id", "x-cinatra-bridge-token"]
STEP_HEADERS = [
    "x-cinatra-declaration-source",
    "x-cinatra-executed-source",
    "x-cinatra-execution-attempt",
    "x-cinatra-raw-source",
    "x-cinatra-step-attestation",
    "x-cinatra-step-node",
]
# cinatra#6469: the signed id of one visit of a model step, on the model bridge only.
STEP_CALL_HEADERS = ["x-cinatra-step-call", "x-cinatra-step-call-attestation"]
CONTEXT_HEADERS = ["x-cinatra-context-attestation", "x-cinatra-context-node"]
HEADERS_OF = {
    PASSTHROUGH: sorted(ROUTE_HEADERS + STEP_HEADERS),
    LLM_BRIDGE: sorted(ROUTE_HEADERS + STEP_HEADERS + STEP_CALL_HEADERS + ["x-cinatra-run-token"]),
    CONTEXT_FINALIZE: sorted(ROUTE_HEADERS + CONTEXT_HEADERS + ["x-cinatra-run-token"]),
}


def _question(node_id: str) -> Dict[str, Any]:
    return {
        "component_type": "InputMessageNode",
        "id": node_id,
        "name": node_id,
        "message": "Which topic?",
        "inputs": [],
        "outputs": [{"title": f"{node_id}_answer", "type": "string"}],
    }


class _Mounted:
    """One flow mounted by the runtime's parent app, with one conversation."""

    def __init__(self, client: Any, app: Any) -> None:
        self._client = client
        self.context_id = "resumed-step-ctx"
        self.sent = 0
        self.result: Dict[str, Any] = {}
        (self.label, agent), = app.state.registry._active.items()
        self.store = agent.server._storage

    def send(self, text: str) -> str:
        """Send one message (the first starts the flow, each later one answers a
        question); return the task's state."""
        import agent_loader

        self.sent += 1
        metadata: Dict[str, Any] = {
            agent_loader.CINATRA_RUN_TOKEN_MESSAGE_KEY: f"run-token-of-leg-{self.sent}",
            agent_loader.CINATRA_EXECUTION_ATTEMPT_MESSAGE_KEY: f"attempt-{self.sent}",
        }
        if self.sent > 1:
            metadata[agent_loader.CINATRA_ANSWER_MESSAGE_KEY] = True
        answer = self._client.post(
            f"/agents/{self.label}/",
            json={
                "jsonrpc": "2.0",
                "id": str(self.sent),
                "method": "message/send",
                "params": {
                    "configuration": {"blocking": True, "acceptedOutputModes": ["text"]},
                    "message": {
                        "kind": "message",
                        "role": "user",
                        "messageId": f"m-{self.sent}",
                        "contextId": self.context_id,
                        "parts": [{"kind": "text", "text": text}],
                        "metadata": metadata,
                    },
                },
            },
        )
        assert answer.status_code == 200, answer.text
        self.result = answer.json()["result"]
        return self.result["status"]["state"]

    def edit_stored_conversation(self, old: str, new: str) -> None:
        """Change the text the next answer builds the flow from."""
        config = self.store.storage_config
        column = config.conversation_turn_state_column_name
        where = {config.conversation_id_column_name: self.context_id, config.is_last_turn_column_name: 1}
        (row,) = self.store.datastore.list(collection_name=config.table_name, where=where)
        assert old in row[column]
        self.store.datastore.update(
            collection_name=config.table_name, where=where, update={column: row[column].replace(old, new)}
        )


@pytest.fixture
def mounted(monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge, tmp_path: Any) -> Iterator[Any]:
    """A callable that mounts a flow document and returns its `_Mounted`."""
    from starlette.testclient import TestClient

    import agent_loader

    _patch_both(monkeypatch, attest_key=ATTEST_KEY)
    opened: List[Any] = []

    def mount(doc: Dict[str, Any]) -> _Mounted:
        source = tmp_path / "cinatra" / "resumed-step" / "cinatra" / "oas.json"
        source.parent.mkdir(parents=True)
        doc = dict(doc, metadata={"cinatra": {"packageName": "@cinatra/resumed-step"}})
        source.write_text(json.dumps(doc), encoding="utf-8")
        with monkeypatch.context() as building:
            # The build patches the real class, not the fixture's factory.
            building.setattr(httpx, "AsyncClient", httpx._client.AsyncClient)
            app = agent_loader.build_parent_app(tmp_path)
        client = TestClient(app)
        client.__enter__()
        opened.append(client)
        return _Mounted(client, app)

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        yield mount
        for client in opened:
            client.__exit__(None, None, None)


def _resumed_flow(middle: Dict[str, Dict[str, Any]], inputs: List[str] = ()) -> Dict[str, Any]:
    return dict(_flow("resumed-step", middle, inputs), agentspec_version="26.1.0")


@pytest.mark.parametrize("written", list(HEADERS_OF), ids=["passthrough", "llm-bridge", "context-finalize"])
@pytest.mark.parametrize("questions", [0, 1, 2])
def test_a_step_calls_the_host_with_its_headers_after_every_number_of_answers(
    bridge: _CountingBridge, mounted: Any, written: str, questions: int
) -> None:
    middle = {f"ask{n}": _question(f"ask{n}") for n in range(questions)}
    run = mounted(_resumed_flow({**middle, "call": _api_node(written, [])}))

    for _ in range(questions):
        assert run.send("a topic") == "input-required"
        assert bridge.requests == []
    assert run.send("a topic") == "completed"

    (sent,) = bridge.requests
    assert str(sent.url) == written.replace(BASE, APP_BASE_URL)
    assert _cinatra_headers(sent) == HEADERS_OF[written]
    assert sent.headers["X-Cinatra-A2A-Context-Id"] == run.context_id
    # The credentials are those of the message that started this leg.
    if "x-cinatra-run-token" in HEADERS_OF[written]:
        assert sent.headers["X-Cinatra-Run-Token"] == f"run-token-of-leg-{questions + 1}"
    if "x-cinatra-step-node" in HEADERS_OF[written]:
        assert sent.headers["X-Cinatra-Step-Node"] == "call"
        assert sent.headers["X-Cinatra-Execution-Attempt"] == f"attempt-{questions + 1}"


@pytest.mark.parametrize("asked_in", ["the subflow", "the outer flow"])
def test_a_step_of_a_nested_flow_calls_the_host_with_its_headers_after_an_answer(
    bridge: _CountingBridge, mounted: Any, asked_in: str
) -> None:
    call = _api_node(LLM_BRIDGE, [])
    if asked_in == "the subflow":
        doc = _in_subflow(_flow("inner", {"ask": _question("ask"), "call": call}))
    else:
        doc = _in_subflow(_flow("inner", {"call": call}), before=_question("ask"))
    run = mounted(doc)

    assert run.send("a topic") == "input-required"
    assert run.send("a topic") == "completed"

    (sent,) = bridge.requests
    assert _cinatra_headers(sent) == HEADERS_OF[LLM_BRIDGE]


def test_a_step_before_and_a_step_after_the_question_carry_the_same_headers(
    bridge: _CountingBridge, mounted: Any
) -> None:
    before = dict(_api_node(PASSTHROUGH, [], name="Before"), id="before")
    run = mounted(_resumed_flow({"before": before, "ask": _question("ask"), "call": _api_node(PASSTHROUGH, [])}))

    assert run.send("a topic") == "input-required"
    assert run.send("a topic") == "completed"

    assert [_cinatra_headers(sent) for sent in bridge.requests] == [HEADERS_OF[PASSTHROUGH]] * 2


@pytest.mark.parametrize(
    ("mounted_url", "stored", "rebuilt"),
    [
        # Mounted with one host route, rebuilt with another.
        (PASSTHROUGH, "/api/agents/passthrough", "/api/llm-bridge"),
        # Mounted with a host address that is no route, rebuilt with a route.
        (BASE + "/api/other", "/api/other", "/api/agents/passthrough"),
        # Mounted with the literal base URL, which is no written form.
        (APP_BASE_URL + "/api/agents/passthrough", "id: call", "id: call"),
        # A rebuilt step whose id no mounted step has.
        (PASSTHROUGH, "apicallstep/call", "apicallstep/another"),
    ],
    ids=["another route", "no route at the mount", "literal at the mount", "unknown step"],
)
def test_a_rebuilt_step_that_is_not_as_mounted_gets_no_cinatra_header(
    bridge: _CountingBridge, mounted: Any, mounted_url: str, stored: str, rebuilt: str
) -> None:
    run = mounted(_resumed_flow({"ask": _question("ask"), "call": _api_node(mounted_url, [])}))

    assert run.send("a topic") == "input-required"
    run.edit_stored_conversation(stored, rebuilt)
    assert run.send("a topic") == "completed"

    (sent,) = bridge.requests
    assert _cinatra_headers(sent) == []


def test_an_address_that_an_answer_completes_gets_no_cinatra_header(
    bridge: _CountingBridge, mounted: Any
) -> None:
    # The step's url is a template; the answer makes it the bridge's address.
    call = _api_node(BASE + "/api/{{ ask_answer }}", [{"title": "ask_answer", "type": "string"}])
    doc = _resumed_flow({"ask": _question("ask"), "call": call})
    doc["data_flow_connections"].append(
        {"component_type": "DataFlowEdge", "name": "answer",
         "source_node": {"$component_ref": "ask"}, "source_output": "ask_answer",
         "destination_node": {"$component_ref": "call"}, "destination_input": "ask_answer"}
    )
    run = mounted(doc)

    assert run.send("start") == "input-required"
    assert run.send("llm-bridge") == "completed"

    (sent,) = bridge.requests
    assert str(sent.url) == APP_BASE_URL + "/api/llm-bridge"
    assert _cinatra_headers(sent) == []


# ---------------------------------------------------------------------------
# The run goes on with a model step's answer (cinatra#5560)
#
# THE OTHER HALVES of this chain, and the bytes the three share. The core test
# src/lib/__tests__/made-up-extension-border-proof.test.ts (point
# `agent.model-step-tool-answer-is-stored-with-the-run`) runs the TypeScript product up to the
# model's answer: it offers a made-up connector's tool to a model step, the model calls it and
# answers `{"answer":"vellith:hello"}`, and the run's terminal write stores the value. The route
# test src/app/api/llm-bridge/__tests__/declared-step-failure.test.ts (case "answers the model's
# schema-shaped JSON as the response, byte for byte") runs the real POST handler
# (src/app/api/llm-bridge/route.ts:2526-2535) with that text as the model's answer and asserts
# the response body is those same bytes. THIS test starts there: those bytes are the host's
# answer to the model step's bridge call, and the loader and the runtime library, mounted the
# way the product mounts an agent, carry the answer to a later step and to the end. The core
# test writes by hand what this test runs (the flow runtime's carry); this test writes by hand
# what the route test runs (the host's answer).
#
# REAL here: the loader's reading and patching of the flow (the declared output schema, the
# bridge token and step headers), the parent app and A2A server, the pinned wayflowcore's
# ApiCallStep with its own HTTP client, the data edges between steps and to the end node,
# and the end-node outputs part the runtime hands the host (`__cinatra_endnode_outputs__`).
# STOOD IN: the host's answers to the two bridge calls (the `bridge` fixture's transport); no
# HTTP server runs, so the route and its reading of `metadata.cinatra.tools` are not run here,
# and the tool call, which happens inside the host, does not show in this flow (the declaration
# rides the step node untouched). NOT PROVEN by any of the three tests: one single run through
# all of it (the route over HTTP with this runtime's request and a model that calls a tool), and
# the run token over HTTP (the core test mints and verifies it, but never carries it as a bearer
# header through the real /api/mcp transport).
# ---------------------------------------------------------------------------

MODEL_ANSWER = "vellith:hello"
# The host's answer to the model step's call: the bytes the route test asserts the route answers
# for the model's text, and the core test's model answers.
ROUTE_RESPONSE = b'{"answer":"vellith:hello"}'
# The `output_schema` the loader sends for a step that declares the one output `answer` (a string);
# the core test hands its model the same schema.
ANSWER_SCHEMA = {
    "type": "object",
    "properties": {"answer": {"type": "string", "title": "answer"}},
    "required": ["answer"],
    "additionalProperties": False,
}
SECOND_ANSWER = "told the reader"
MODEL_STEP = "vellith-ask"
NEXT_STEP = "vellith-tell"


def _model_step_chain_flow(cut_edge: bool = False) -> Dict[str, Any]:
    """start -> model step -> a second step that uses its answer -> end.

    The model step declares a connector's tool in `metadata.cinatra.tools` and an
    output `answer`; the second step is a bridge call whose body (`user`) is that
    answer; the end node outputs the model step's answer and the second step's reply.
    `cut_edge` leaves out the data edge that carries the answer to the second step.
    """
    text = lambda title: {"title": title, "type": "string"}  # noqa: E731
    ref = lambda name: {"$component_ref": name}  # noqa: E731

    def control(a: str, b: str) -> Dict[str, Any]:
        return {"component_type": "ControlFlowEdge", "name": f"{a}>{b}", "from_node": ref(a), "to_node": ref(b)}

    def carry(source: str, destination: str, title: str) -> Dict[str, Any]:
        return {"component_type": "DataFlowEdge", "name": f"{source}.{title}>{destination}.{title}",
                "source_node": ref(source), "source_output": title,
                "destination_node": ref(destination), "destination_input": title}

    ask = {
        "component_type": "ApiNode", "id": MODEL_STEP, "name": "ask", "url": LLM_BRIDGE, "http_method": "POST",
        "data": {"system": "Answer with the tool's value.", "user": "Say hello.", "agent_id": "vellith-relay-agent",
                 "toolbox_ids": ["cinatra-mcp"]},
        "inputs": [], "outputs": [text("answer")],
        "metadata": {"cinatra": {"tools": ["vellith_echo"]}},
    }
    tell = {
        "component_type": "ApiNode", "id": NEXT_STEP, "name": "tell", "url": LLM_BRIDGE, "http_method": "POST",
        "data": {"system": "Tell the reader.", "user": "{{ answer }}", "agent_id": "vellith-relay-agent",
                 "toolbox_ids": ["cinatra-mcp"]},
        "inputs": [text("answer")], "outputs": [text("reply")],
    }
    edges = [carry("ask", "end", "answer"), carry("tell", "end", "reply")]
    if not cut_edge:
        edges.insert(0, carry("ask", "tell", "answer"))
    return {
        "agentspec_version": "26.1.0", "component_type": "Flow", "id": "vellith-chain", "name": "vellith-chain",
        "inputs": [], "outputs": [text("answer"), text("reply")],
        "start_node": ref("start"), "nodes": [ref("start"), ref("ask"), ref("tell"), ref("end")],
        "control_flow_connections": [control("start", "ask"), control("ask", "tell"), control("tell", "end")],
        "data_flow_connections": edges,
        "$referenced_components": {
            "start": {"component_type": "StartNode", "id": "start", "name": "S", "inputs": []},
            "ask": ask,
            "tell": tell,
            "end": {"component_type": "EndNode", "id": "end", "name": "E",
                    "inputs": [text("answer"), text("reply")], "outputs": [text("answer"), text("reply")]},
        },
    }


def _end_data(result: Dict[str, Any]) -> Dict[str, Any]:
    """The end-node outputs the runtime handed the host with a finished task: the one data
    part of the task's history under the sentinel key."""
    import agent_loader

    found = [
        part["data"]
        for message in result.get("history", [])
        for part in message.get("parts", [])
        if part.get("kind") == "data" and agent_loader.CINATRA_ENDNODE_OUTPUTS_SENTINEL in part.get("data", {})
    ]
    assert len(found) == 1, result
    return found[0]


def _end_outputs(result: Dict[str, Any]) -> Dict[str, Any]:
    import agent_loader

    data = _end_data(result)
    outputs = data[agent_loader.CINATRA_ENDNODE_OUTPUTS_SENTINEL]
    assert data[agent_loader.CINATRA_ENDNODE_OUTPUT_NAMES] == sorted(outputs)
    return outputs


def test_finished_task_omits_unknown_output_names(
    bridge: _CountingBridge, mounted: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    import agent_loader

    bridge.script = [(200, ROUTE_RESPONSE), (200, {"reply": SECOND_ANSWER})]
    run = mounted(_model_step_chain_flow())
    monkeypatch.setattr(agent_loader, "_endnode_output_names", lambda *_: None)
    assert run.send("start") == "completed"

    data = _end_data(run.result)
    assert data[agent_loader.CINATRA_ENDNODE_OUTPUTS_SENTINEL] == {"answer": MODEL_ANSWER, "reply": SECOND_ANSWER}
    assert agent_loader.CINATRA_ENDNODE_OUTPUT_NAMES not in data


def test_a_model_steps_answer_reaches_the_next_step_and_the_end_of_the_run(
    bridge: _CountingBridge, mounted: Any
) -> None:
    # The host answers the model step with the bytes the route returns for the model's JSON answer
    # (src/app/api/llm-bridge/route.ts:2526-2535), and the second step with its own.
    bridge.script = [(200, ROUTE_RESPONSE), (200, {"reply": SECOND_ANSWER})]
    run = mounted(_model_step_chain_flow())

    assert run.send("start") == "completed"

    first, second = bridge.requests
    # The model step's request is the bridge call of the step the flow declared the tool on: it
    # names that step (the route reads the step's declaration by this id) and asks for the
    # declared output's shape, so the host answers JSON that holds `answer`.
    assert first.headers["X-Cinatra-Step-Node"] == MODEL_STEP
    assert json.loads(first.content)["output_schema"] == ANSWER_SCHEMA
    # The second call's body carries exactly the model step's answer.
    assert second.headers["X-Cinatra-Step-Node"] == NEXT_STEP
    assert json.loads(second.content)["user"] == MODEL_ANSWER
    # The end of the run holds the model step's answer, and the second step's reply.
    assert _end_outputs(run.result) == {"answer": MODEL_ANSWER, "reply": SECOND_ANSWER}


# The install compiler reads the same document in made-up-agent-map.test.ts.
# The list contains row ids. MapNode infers both iterated_ ports from the
# subflow, but only the array edge iterates. The run id stays scalar.
@pytest.mark.parametrize(
    ("tool", "answers"),
    [
        ("extension_data", [{"updated": 1}, {"updated": 1}, {"updated": 1}]),
        ("extension_data", [{"updated": 1}, {"updated": 0}, {"updated": 1}]),
        ("objects_save", [{"objectId": "note-b"}, {"objectId": "note-a"}, {"objectId": "note-c"}]),
    ],
    ids=["claim", "miss-middle-claim", "save"],
)
def test_a_map_calls_passthrough_once_per_row_and_collects_each_answer(
    bridge: _CountingBridge, mounted: Any, tool: str, answers: List[Dict[str, Any]]
) -> None:
    from pathlib import Path

    doc = json.loads(Path(__file__).with_name("vellith-map.json").read_text(encoding="utf-8"))
    note = "@example-org/vellith-notes:note"
    if tool == "objects_save":
        inner = doc["$referenced_components"]["each"]["subflow"]
        inner["$referenced_components"]["vellith-call"]["data"] = {
            "tool": "objects_save",
            "agent_run_id": "{{ agent_run_id }}",
            "input": {"typeHint": note, "rawData": {"key": "{{ row_id }}", "text": "Note {{ row_id }}"}},
        }

    rows = ["stem", "leaf", "twig"]
    run_id = "vellith-run"
    bridge.script = [(200, answer) for answer in answers]
    run = mounted(doc)
    assert run.send(json.dumps({"rows": rows, "agent_run_id": run_id})) == "completed", run.result

    assert len(bridge.requests) == len(rows)
    for row, sent in zip(rows, bridge.requests):
        assert sent.method == "POST"
        assert str(sent.url) == APP_BASE_URL + "/api/agents/passthrough"
        assert _cinatra_headers(sent) == HEADERS_OF[PASSTHROUGH]
        assert sent.headers["X-Cinatra-Bridge-Token"] == BRIDGE_TOKEN
        assert sent.headers["X-Cinatra-A2A-Context-Id"] == run.context_id
        assert sent.headers["X-Cinatra-Step-Node"] == "vellith-call"
        assert sent.headers["X-Cinatra-Execution-Attempt"] == "attempt-1"
        expected = (
            {
                "operation": "updateWhere", "table": "work", "where": {"id": row},
                "expect": {"state": "open", "deadline": {"beforeOrAtNow": True}},
                "set": {"holder": run_id, "deadline": {"boundNow": {"plusMs": 1000}}},
            }
            if tool == "extension_data"
            else {"typeHint": note, "rawData": {"key": row, "text": f"Note {row}"}}
        )
        assert json.loads(sent.content) == {"tool": tool, "agent_run_id": run_id, "input": expected}

    # ApiNode's http_response is the complete response text for one call.
    assert [json.loads(value) for value in _end_outputs(run.result)["answers"]] == answers


# ---------------------------------------------------------------------------
# cinatra#6310 — an A2AAgent step's call to the host's A2A proxy carries the
# calling task's context id beside the bridge token, from the same httpx send
# patch (A2AAgent's discovery and send_message calls go through
# httpx.AsyncClient.send and bypass ApiCallStep). The proxy reads it to know
# which run calls, and refuses a run of a private test install (and a call that
# carries none). Only that path gets it; another host path, another host, and a
# task with no context id get no context id from this patch.
# ---------------------------------------------------------------------------

A2A_CONTEXT_ID = "a2a-proxy-ctx-6310"
A2A_PROXY_URL = APP_BASE_URL + "/api/a2a/agents/fixture-vendor/child-agent"


def _a2a_post(url: str, context_id: Optional[str]) -> None:
    """Send one A2A JSON-RPC post the way A2AAgent does (an httpx.AsyncClient),
    inside a task whose context id is `context_id` (or none)."""
    import agent_loader

    async def call() -> None:
        async with httpx.AsyncClient() as client:
            await client.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "message/send", "params": {}})

    mark = agent_loader._WAYFLOW_CONTEXT_ID.set(context_id or "")
    try:
        asyncio.run(call())
    finally:
        agent_loader._WAYFLOW_CONTEXT_ID.reset(mark)


def test_an_a2a_proxy_call_carries_the_bridge_token_and_the_callers_context_id(
    monkeypatch: pytest.MonkeyPatch, bridge: _CountingBridge
) -> None:
    _patch_both(monkeypatch)

    _a2a_post(A2A_PROXY_URL, A2A_CONTEXT_ID)

    assert len(bridge.requests) == 1
    sent = bridge.requests[0]
    assert sent.headers.get("X-Cinatra-Bridge-Token") == BRIDGE_TOKEN
    assert sent.headers.get("X-Cinatra-A2A-Context-Id") == A2A_CONTEXT_ID


@pytest.mark.parametrize(
    ("url", "context_id", "expected"),
    [
        # Another path of the host: the bridge token only.
        (APP_BASE_URL + "/api/oas-lint/scan-all", A2A_CONTEXT_ID, ["x-cinatra-bridge-token"]),
        # The proxy path on another host: nothing.
        (OTHER_BASE_URL + "/api/a2a/agents/fixture-vendor/child-agent", A2A_CONTEXT_ID, []),
        # A task with no context id: the bridge token only (the proxy refuses it).
        (A2A_PROXY_URL, None, ["x-cinatra-bridge-token"]),
    ],
    ids=["another host path", "another host", "no context id"],
)
def test_only_an_a2a_proxy_call_of_a_task_with_a_context_id_gets_it(
    monkeypatch: pytest.MonkeyPatch,
    bridge: _CountingBridge,
    url: str,
    context_id: Optional[str],
    expected: List[str],
) -> None:
    _patch_both(monkeypatch)

    _a2a_post(url, context_id)

    assert len(bridge.requests) == 1
    assert _cinatra_headers(bridge.requests[0]) == expected


# ---------------------------------------------------------------------------
# One objects_save call for each item of a list (cinatra#6464)
#
# The made-up flow of fixtures/map_node_save_each_contact.json: a model step answers a list of
# contacts, and a MapNode runs a subflow with one passthrough step, objects_save, for each of
# them. THE OTHER HALF is packages/agents/src/__tests__/flow-step-save-origin-6464.integration.test.ts:
# it posts the bodies this test reads here (it renders them from the same fixture) to the real
# passthrough route on a real Postgres. REAL here: the mount, the pinned runtime library and the
# loader's patches. STOOD IN: the host's answers.
# ---------------------------------------------------------------------------

EXAMPLE_CONTACTS = [{"id": f"crm-{n}", "name": f"Contact \"{n}\""} for n in (1, 2, 3)]


def _save_each_flow() -> Dict[str, Any]:
    path = Path(__file__).resolve().parent / "fixtures" / "map_node_save_each_contact.json"
    return json.loads(path.read_text(encoding="utf-8"))


def _saved(contact: Dict[str, str]) -> Tuple[int, Dict[str, Any]]:
    return (200, {"objectId": f"object-of-{contact['id']}", "isNew": True})


def _save_bodies(bridge: _CountingBridge) -> List[Dict[str, Any]]:
    saves = [sent for sent in bridge.requests if sent.url.path == "/api/agents/passthrough"]
    assert all(_cinatra_headers(sent) == HEADERS_OF[PASSTHROUGH] for sent in saves)
    # The signed step is the one inside the subflow, which the host finds in the bound flow.
    assert {sent.headers["X-Cinatra-Step-Node"] for sent in saves} <= {"save_pointer"}
    return [json.loads(sent.content) for sent in saves]


def _save_body(contact: Dict[str, str]) -> Dict[str, Any]:
    return {
        "tool": "objects_save",
        "agent_run_id": "run-under-test",
        "input": {
            "typeHint": "@example-org/example-crm:contact",
            "rawData": {"type": "contact", "external_id": contact["id"], "name": contact["name"]},
        },
    }


def test_a_map_node_sends_one_save_for_each_contact(bridge: _CountingBridge, mounted: Any) -> None:
    bridge.script = [(200, {"contacts": EXAMPLE_CONTACTS}), *map(_saved, EXAMPLE_CONTACTS)]
    run = mounted(_save_each_flow())

    assert run.send(json.dumps({"cinatra_run_id": "run-under-test"})) == "completed"

    assert _save_bodies(bridge) == [_save_body(contact) for contact in EXAMPLE_CONTACTS]
    assert _end_outputs(run.result) == {"pointerIds": [f"object-of-{c['id']}" for c in EXAMPLE_CONTACTS]}


def test_a_failed_save_of_one_contact_is_sent_again_and_the_run_goes_on(
    bridge: _CountingBridge, mounted: Any
) -> None:
    one, two, three = EXAMPLE_CONTACTS
    failed = (500, {"error": "The tool call failed."})
    bridge.script = [(200, {"contacts": EXAMPLE_CONTACTS}), _saved(one), failed, failed, _saved(two), _saved(three)]
    run = mounted(_save_each_flow())

    assert run.send(json.dumps({"cinatra_run_id": "run-under-test"})) == "completed"

    assert _save_bodies(bridge) == [_save_body(c) for c in (one, two, two, two, three)]


def test_a_save_that_keeps_failing_ends_the_run_failed(
    bridge: _CountingBridge, mounted: Any
) -> None:
    """Three tries, then the run is failed. The contacts before the failing one were saved.

    STATED LIMITS: a MapNode goes through its list in order and stops at the first step that
    fails, so the contacts AFTER the failing one are not tried in that run (pinned here). The
    failed task carries no text, so the run shows that it failed, not which contact or why; the
    host answer is in the log of the flow service.
    """
    one, two, _three = EXAMPLE_CONTACTS
    bridge.script = [(200, {"contacts": EXAMPLE_CONTACTS}), _saved(one), (500, {"error": "The tool call failed."})]
    run = mounted(_save_each_flow())

    assert run.send(json.dumps({"cinatra_run_id": "run-under-test"})) == "failed"

    assert _save_bodies(bridge) == [_save_body(c) for c in (one, two, two, two)]


VELLITH_NOTE = "@quorvane/vellith-artifact:note"


def test_a_context_pick_reaches_the_typed_content_read(bridge: _CountingBridge, mounted: Any) -> None:
    pick = [{"artifactId": "vellith-note-a", "representationRevisionId": "vellith-rev-a1",
             "semanticAssertionId": "vellith-assert-a"}]
    refs = {"title": "selectedRefs", "type": "array", "items": {"type": "object"}}
    call = _api_node(PASSTHROUGH, [refs])
    call["data"] = {
        "tool": "artifact_content_read", "agent_run_id": "vellith-run",
        # The comment names the port: a step's inputs are read from the plain
        # `{{ name }}` form only, as the pinned flows' steps write it.
        "input": {
            "objectType": VELLITH_NOTE,
            "references": "{# pyagentspec-input-hint (do not remove): {{ selectedRefs }} #}{{ selectedRefs | tojson }}",
        },
    }
    doc = _resumed_flow({"call": call}, ["selectedRefs"])
    doc["inputs"] = doc["$referenced_components"]["resumed-step-s"]["inputs"] = [refs]
    bridge.script = [(200, {"contents": []})]
    run = mounted(doc)
    assert run.send(json.dumps({"selectedRefs": pick})) == "completed", run.result

    (sent,) = bridge.requests
    assert str(sent.url) == APP_BASE_URL + "/api/agents/passthrough"
    body = json.loads(sent.content)
    assert body == {
        "tool": "artifact_content_read", "agent_run_id": "vellith-run",
        "input": {"objectType": VELLITH_NOTE, "references": json.dumps(pick)},
    }
    assert json.loads(body["input"]["references"]) == pick


def _vellith_review_flow() -> Dict[str, Any]:
    def text(title: str) -> Dict[str, str]:
        return {"title": title, "type": "string"}

    def carry(source: str, output: str, destination: str, port: str) -> Dict[str, Any]:
        return {"component_type": "DataFlowEdge", "name": f"{source}.{output}>{destination}.{port}",
                "source_node": {"$component_ref": source}, "source_output": output,
                "destination_node": {"$component_ref": destination}, "destination_input": port}

    pair = [text("artifactId"), text("representationRevisionId")]
    gate = dict(_question("review"), message="Approve this note?", inputs=pair)
    gate["metadata"] = {"cinatra": {"surfaceGateInputs": True}}
    plugin = {"component_plugin_name": "NodesPlugin", "component_plugin_version": "26.1.0",
              "branches": ["next"], "input_mapping": {}, "output_mapping": {}}
    # Keep even a malformed answer intact until jq parses it.
    wrap = {
        **plugin, "component_type": "PluginTemplateNode", "id": "wrap", "name": "Wrap",
        "inputs": [text("answer"), text("expected")], "outputs": [text("output")],
        "template": '{"answer": {{ answer | tojson }}, "expected": {{ expected | tojson }}}',
    }
    parse = '(.answer | try fromjson catch null) as $a | $a.review.targets[0] as $t | '
    check = {
        **plugin, "component_type": "PluginExtractNode", "id": "review_answer_check", "name": "Check",
        "inputs": [text("text")], "outputs": [text("verdict"), *pair], "retry": False,
        "output_values": {
            "verdict": parse + 'if $a.approved == true and $a.review.decision == "approved" '
                       'and $t.artifactId == .expected then "approved" else "stop" end',
            "artifactId": parse + '($t.artifactId // "")',
            "representationRevisionId": parse + '($t.representationRevisionId // "")',
        },
    }
    branch = {
        "component_type": "BranchingNode", "id": "route", "name": "Route",
        "inputs": [text("verdict")], "outputs": [], "branches": ["approved", "default"],
        "mapping": {"approved": "approved"},
    }
    call = _api_node(PASSTHROUGH, pair)
    call["data"] = {
        "tool": "artifact_content_read", "agent_run_id": "vellith-run",
        "input": {"objectType": VELLITH_NOTE, "artifactId": "{{ artifactId }}",
                  "representationRevisionId": "{{ representationRevisionId }}"},
    }
    doc = _resumed_flow(
        {"review": gate, "wrap": wrap, "review_answer_check": check, "route": branch, "call": call},
        ["artifactId", "representationRevisionId"],
    )
    start, end = "resumed-step-s", "resumed-step-e"
    finish = doc["$referenced_components"][end]
    doc["outputs"] = finish["inputs"] = finish["outputs"] = [text("verdict")]
    edges = doc["control_flow_connections"]
    edges[-2]["from_branch"] = "approved"
    edges.append({"component_type": "ControlFlowEdge", "name": "stop", "from_branch": "default",
                  "from_node": {"$component_ref": "route"}, "to_node": {"$component_ref": end}})
    doc["data_flow_connections"] = [
        carry(start, "artifactId", "review", "artifactId"),
        carry(start, "representationRevisionId", "review", "representationRevisionId"),
        carry(start, "artifactId", "wrap", "expected"),
        carry("review", "review_answer", "wrap", "answer"),
        carry("wrap", "output", "review_answer_check", "text"),
        carry("review_answer_check", "verdict", "route", "verdict"),
        carry("review_answer_check", "verdict", end, "verdict"),
        carry("review_answer_check", "artifactId", "call", "artifactId"),
        carry("review_answer_check", "representationRevisionId", "call", "representationRevisionId"),
    ]
    return doc


@pytest.mark.parametrize("case", ["approved", "rejected", "malformed", "other"])
def test_only_the_approved_revision_reaches_the_read(bridge: _CountingBridge, mounted: Any, case: str) -> None:
    from pathlib import Path

    answers = json.loads(Path(__file__).with_name("vellith-review-answers.json").read_text(encoding="utf-8"))
    bridge.script = [(200, {"text": "the second text of note a"})]
    run = mounted(_vellith_review_flow())
    start = {"artifactId": "vellith-note-a", "representationRevisionId": "vellith-rev-a1"}
    assert run.send(json.dumps(start)) == "input-required", run.result
    assert bridge.requests == []

    answer = "not JSON" if case == "malformed" else json.dumps(answers[case])
    assert run.send(answer) == "completed", run.result
    if case != "approved":
        assert bridge.requests == []
        assert _end_outputs(run.result) == {"verdict": "stop"}
        return

    assert _end_outputs(run.result) == {"verdict": "approved"}
    (sent,) = bridge.requests
    assert str(sent.url) == APP_BASE_URL + "/api/agents/passthrough"
    assert json.loads(sent.content) == {
        "tool": "artifact_content_read", "agent_run_id": "vellith-run",
        "input": {"objectType": VELLITH_NOTE, "artifactId": "vellith-note-a",
                  "representationRevisionId": "vellith-rev-a2"},
    }
