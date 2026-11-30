"""Regression coverage for input_message.py credential stripping.

These tests guard against credential leaks in executor outputs. The second half
covers the loader's placeholder allow-list (cinatra#5062).
"""
import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any, List

import pytest

from cinatra_executors.input_message import CinatraInputMessageNodeExecutor


def test_invoke_strips_credential_fields() -> None:
    executor = CinatraInputMessageNodeExecutor()
    inputs = {"campaignId": "abc", "bearer_token": "secret", "api_key": "leak"}
    result = asyncio.run(executor._invoke_step_async(inputs, conversation=None))
    assert result.outputs == {"campaignId": "abc"}
    assert "bearer_token" not in result.outputs
    assert "api_key" not in result.outputs


def test_invoke_strips_nested_credential_fields() -> None:
    """Credential keys nested inside dicts or arrays MUST also be stripped."""
    executor = CinatraInputMessageNodeExecutor()
    inputs = {
        "campaignId": "abc",
        "connectionConfig": {"bearer_token": "nested-secret", "endpoint": "http://example.com"},
        "steps": [{"api_key": "step-key", "action": "send"}],
    }
    result = asyncio.run(executor._invoke_step_async(inputs, conversation=None))
    assert result.outputs["connectionConfig"] == {"endpoint": "http://example.com"}
    assert result.outputs["steps"] == [{"action": "send"}]
    assert "bearer_token" not in result.outputs["connectionConfig"]
    assert "api_key" not in result.outputs["steps"][0]


# agent_loader._substitute_placeholders verification.

def test_substitute_placeholders_replaces_cinatra_base_url(monkeypatch) -> None:
    monkeypatch.setenv("CINATRA_BASE_URL", "http://example.test:9000")
    from agent_loader import _substitute_placeholders
    result = _substitute_placeholders("agent_url: {{CINATRA_BASE_URL}}/api/a2a/agents/foo")
    assert result == "agent_url: http://example.test:9000/api/a2a/agents/foo"


def test_substitute_placeholders_default_base_url(monkeypatch) -> None:
    monkeypatch.delenv("CINATRA_BASE_URL", raising=False)
    from agent_loader import _substitute_placeholders
    result = _substitute_placeholders("{{CINATRA_BASE_URL}}/x")
    assert result == "http://host.docker.internal:3000/x"


def test_substitute_placeholders_json_escapes_special_chars(monkeypatch) -> None:
    """The base URL value must be JSON-escaped so a quote or newline in it does
    not break the surrounding JSON document."""
    monkeypatch.setenv("CINATRA_BASE_URL", 'hello "world"\nline2')
    from agent_loader import _substitute_placeholders
    result = _substitute_placeholders('{"key": "{{CINATRA_BASE_URL}}"}')
    assert result == '{"key": "hello \\"world\\"\\nline2"}'


# ---------------------------------------------------------------------------
# cinatra#5062: the loader fills `{{CINATRA_BASE_URL}}` and no other name.
#
# A flow file is data that comes with an extension. `_substitute_placeholders`
# used to replace every `{{UPPER_CASE}}` placeholder with the value of the
# environment variable of that name, so a flow could read the environment of
# this service. It now refuses a flow that carries any other placeholder of
# that form, with a stated reason. The refusal is raised on the mount path, so
# a bad flow fails ITS OWN mount (recorded in /.health failed_agents) and the
# service keeps running. Lower-case / spaced Jinja-style flow inputs
# (`{{ name }}`) are a different thing and stay as they are.
# ---------------------------------------------------------------------------

_SECRET_VALUE = "s3cr3t-value-that-must-never-be-read-5062"
# The repository root when this file runs from a checkout (docker/wayflow/tests/).
# Inside the runtime image the tests sit under /app/tests, which has no such
# ancestor: there is no extensions tree then, and the pinned-pack tests skip.
_PARENTS = Path(__file__).resolve().parents
_REPO_ROOT = _PARENTS[3] if len(_PARENTS) > 3 else _PARENTS[-1]


def _refusal(text: str) -> ValueError:
    from agent_loader import _substitute_placeholders
    with pytest.raises(ValueError) as info:
        _substitute_placeholders(text)
    return info.value


def test_another_placeholder_is_refused_even_when_the_environment_holds_it(
    monkeypatch,
) -> None:
    monkeypatch.setenv("SOME_SERVICE_SECRET", _SECRET_VALUE)
    exc = _refusal('{"url": "{{CINATRA_BASE_URL}}/x", "k": "{{SOME_SERVICE_SECRET}}"}')
    message = str(exc)
    assert type(exc).__name__ == "FlowPlaceholderError"
    assert "SOME_SERVICE_SECRET" in message
    assert "CINATRA_BASE_URL" in message  # the one allowed name is stated
    assert _SECRET_VALUE not in message  # the value is never read or echoed


def test_another_placeholder_is_refused_when_the_environment_lacks_it(
    monkeypatch,
) -> None:
    monkeypatch.delenv("UNKNOWN_VAR", raising=False)
    exc = _refusal("hello {{UNKNOWN_VAR}} world")
    assert type(exc).__name__ == "FlowPlaceholderError"
    assert "UNKNOWN_VAR" in str(exc)


def test_every_refused_name_is_listed_once_in_order() -> None:
    message = str(_refusal("{{B_NAME}} {{A_NAME}} {{B_NAME}} {{_LEAD}} {{X9}}"))
    assert message.index("B_NAME") < message.index("A_NAME") < message.index("_LEAD")
    assert message.count("B_NAME") == 1


def test_at_most_ten_refused_names_are_listed_with_the_count_of_the_rest() -> None:
    text = " ".join("{{NAME_%02d}}" % i for i in range(25)) + " {{NAME_00}}"
    message = str(_refusal(text))
    assert message.count("{{NAME_") == 10
    assert "{{NAME_09}}" in message and "{{NAME_10}}" not in message
    assert "and 15 more" in message


def test_an_escaped_spelling_is_never_substituted(monkeypatch) -> None:
    # `\u0053` is "S". The loader reads the text it is given and fills only the
    # literal `{{CINATRA_BASE_URL}}`: an escaped spelling of ANY name, the
    # allowed one included, is left as it is (the allowed one then fails at
    # mount); no spelling makes the loader read another environment variable.
    from agent_loader import _substitute_placeholders
    monkeypatch.setenv("SECRET_X", _SECRET_VALUE)
    monkeypatch.setenv("CINATRA_BASE_URL", "http://base.test")
    for text in (
        '{"k": "{{\\u0053ECRET_X}}"}',
        '{"k": "{{CINATRA_BASE_\\u0055RL}}/x"}',
    ):
        assert _substitute_placeholders(text) == text
        assert _SECRET_VALUE not in _substitute_placeholders(text)


def test_a_literal_secret_placeholder_is_refused_and_its_value_never_appears(
    monkeypatch,
) -> None:
    monkeypatch.setenv("SECRET_X", _SECRET_VALUE)
    exc = _refusal('{"k": "{{SECRET_X}}"}')
    assert type(exc).__name__ == "FlowPlaceholderError"
    assert "SECRET_X" in str(exc)
    assert _SECRET_VALUE not in str(exc)


@pytest.mark.parametrize(
    "text",
    [
        "{{ name }}",
        "{{name}}",
        "{{ NAME }}",  # spaced: not the loader's placeholder form
        "{{ x | tojson }}",
        "{{lower_Case}}",
        "{{1ABC}}",
        "{{}}",
        "${SOME_ENV}",
    ],
)
def test_jinja_style_flow_inputs_are_left_alone(text: str, monkeypatch) -> None:
    from agent_loader import _substitute_placeholders
    monkeypatch.setenv("NAME", _SECRET_VALUE)
    monkeypatch.setenv("name", _SECRET_VALUE)
    assert _substitute_placeholders(text) == text


def _flow_body(url: str) -> str:
    return json.dumps(
        {
            "metadata": {"cinatra": {"packageName": "@example-org/probe"}},
            "component_type": "Flow",
            "url": url,
        }
    )


class _StubLoader:
    """Records the text `_mount_one_sync` hands to the real loader."""

    class Reached(Exception):
        pass

    def __init__(self) -> None:
        self.texts: List[str] = []

    def load_json(self, text: str) -> Any:
        self.texts.append(text)
        raise _StubLoader.Reached()


def _mount(tmp_path: Path, url: str, loader: _StubLoader) -> None:
    import agent_loader
    body = _flow_body(url)
    oas = tmp_path / "cinatra" / "oas.json"
    oas.parent.mkdir(parents=True)
    oas.write_text(body, encoding="utf-8")
    agent_loader._mount_one_sync(
        loader,
        "example-org",
        "probe",
        oas,
        hashlib.sha256(body.encode("utf-8")).hexdigest(),
        "http://base.test",
    )


def test_mount_refuses_a_flow_with_another_placeholder_before_the_loader(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("SOME_SERVICE_SECRET", _SECRET_VALUE)
    loader = _StubLoader()
    with pytest.raises(ValueError) as info:
        _mount(tmp_path, "{{SOME_SERVICE_SECRET}}/api", loader)
    assert type(info.value).__name__ == "FlowPlaceholderError"
    assert "SOME_SERVICE_SECRET" in str(info.value)
    assert loader.texts == []  # nothing was handed to wayflow


def test_mount_fills_the_base_url_and_reaches_the_loader(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setenv("CINATRA_BASE_URL", "http://base.test")
    monkeypatch.setenv("SOME_SERVICE_SECRET", _SECRET_VALUE)
    loader = _StubLoader()
    with pytest.raises(_StubLoader.Reached):
        _mount(tmp_path, "{{CINATRA_BASE_URL}}/api", loader)
    assert len(loader.texts) == 1
    assert "http://base.test/api" in loader.texts[0]
    assert "{{" not in loader.texts[0]
    assert _SECRET_VALUE not in loader.texts[0]


@pytest.mark.asyncio
async def test_one_refused_flow_fails_only_its_own_mount(
    tmp_path: Path, http_client_factory, capsys, monkeypatch
) -> None:
    """The service starts, /.health reports the refused agent, the reason is
    logged. (Another agent mounting beside it needs wayflowcore, which only the
    wayflow image carries; the per-agent try/except is what is exercised.)

    `build_parent_app` patches wayflowcore at start and fails closed without it,
    so this test runs inside the wayflow image only and skips elsewhere."""
    pytest.importorskip("wayflowcore")
    from agent_loader import build_parent_app
    monkeypatch.setenv("SOME_SERVICE_SECRET", _SECRET_VALUE)
    slug_dir = tmp_path / "example-org" / "probe"
    body = _flow_body("{{SOME_SERVICE_SECRET}}/api")
    (slug_dir / "cinatra").mkdir(parents=True)
    (slug_dir / "cinatra" / "oas.json").write_text(body, encoding="utf-8")
    marker = {
        "packageName": "@example-org/probe",
        "packageVersion": "1.0.0",
        "oasSha256": hashlib.sha256(body.encode("utf-8")).hexdigest(),
        "publishedAt": "2026-05-13T00:00:00+00:00",
    }
    (slug_dir / ".cinatra-published.json").write_text(
        json.dumps(marker) + "\n", encoding="utf-8"
    )

    app = build_parent_app(tmp_path)
    async with http_client_factory(app) as client:
        r = await client.get("/.health")

    assert r.status_code == 200
    health = r.json()
    assert health.get("status") == "degraded"
    assert "example-org/probe" in json.dumps(health.get("failed_agents"))
    out = capsys.readouterr().out
    assert "FAILED to mount example-org/probe" in out
    assert "FlowPlaceholderError" in out
    assert "SOME_SERVICE_SECRET" in out
    assert _SECRET_VALUE not in out


# The pinned packs load unchanged: no flow the loader reads carries a name
# other than the base URL placeholder.

_EXTENSIONS = _REPO_ROOT / "extensions"
_PACK_FLOWS = (
    sorted(_EXTENSIONS.glob("*/*/cinatra/oas.json")) if _EXTENSIONS.is_dir() else []
)


@pytest.mark.skipif(not _PACK_FLOWS, reason="no extensions/ tree to scan")
@pytest.mark.parametrize(
    "oas_path", _PACK_FLOWS, ids=[p.parent.parent.name for p in _PACK_FLOWS]
)
def test_pinned_pack_flow_substitutes_unchanged(oas_path: Path, monkeypatch) -> None:
    from agent_loader import _substitute_placeholders
    from context_subflow_injection import inject_context_subflows
    monkeypatch.setenv("CINATRA_BASE_URL", "http://base.test")
    raw = oas_path.read_text(encoding="utf-8")
    # The raw text, as the mount path reads it: only the base URL changes.
    assert _substitute_placeholders(raw) == raw.replace(
        "{{CINATRA_BASE_URL}}", "http://base.test"
    )
    # The document after the loader's own context-subflow composition (the
    # template carries placeholders of its own) must not be refused either.
    parsed = json.loads(raw)
    if isinstance(parsed, dict):
        composed, _report = inject_context_subflows(parsed, oas_path.parent.parent.name)
        _substitute_placeholders(json.dumps(composed))  # must not raise


def test_the_context_subflow_template_carries_only_the_base_url_placeholder() -> None:
    import agent_loader
    from agent_loader import _substitute_placeholders
    template = Path(agent_loader.__file__).parent / "context_subflow_template.json"
    _substitute_placeholders(template.read_text(encoding="utf-8"))  # must not raise
