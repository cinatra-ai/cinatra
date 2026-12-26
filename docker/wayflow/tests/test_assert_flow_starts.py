"""Exercise the real loader in a child process and the host with a Docker stand-in."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from . import assert_flow_starts as check


def inside(tmp_path, mode, flow=None, *, expected_log=None, launch=(), timeout=120):
    if flow is not None:
        path = tmp_path / check.OAS
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(flow))
    result = subprocess.run(
        [sys.executable, *launch, check.__file__, "--inside", mode, "--source", str(tmp_path)],
        env={
            **os.environ,
            "CINATRA_AGENT_STATE_DIR": str(tmp_path / ".state"),
            "CINATRA_ALLOW_NO_BRIDGE_TOKEN": "1",
            "CINATRA_ALLOW_NO_CONTEXT_ATTEST_KEY": "1",
        },
        capture_output=True, text=True, errors="replace", timeout=timeout, check=True,
    )
    assert "[agent_loader]" in result.stderr
    if expected_log:
        assert expected_log in result.stderr
    assert len(result.stdout.splitlines()) == 1
    return json.loads(result.stdout)


def test_control_starts(tmp_path):
    result = inside(tmp_path, "control", expected_log="backfill marker example-org/greeting ")
    assert result == {"started": True, "answer": "", "templates": []}


def load_template(tmp_path, text):
    flow = json.loads(check.CONTROL.read_text())
    flow["$referenced_components"]["greet"]["template"] = text
    return inside(tmp_path, "package", flow)


@pytest.mark.parametrize("text,reason", [
    ("{{ visitor.upper() }}" + "x" * 170, "a call"),
    ("{% macro greet(name) %}{{ name }}{% endmacro %}{{ greet(visitor) }}", "a call"),
    ("{% macro wrap(x) %}{{ caller() }}{% endmacro %}{% call wrap(visitor) %}hi{% endcall %}", "a call"),
    ("{% for c in visitor %}{{ loop.revindex }}{% endfor %}", "loop.revindex"),
    ('{% for c in visitor %}{{ loop["cycle"] }}{% endfor %}', "loop.cycle"),
])
def test_refused_at_render(tmp_path, text, reason):
    from wayflowcore._utils._templating_helpers import SecurityException, render_str_template

    result = load_template(tmp_path, text)
    assert result["started"] is True, result["answer"]
    assert result["templates"] == [f"{reason} in the template: {text[:160]}"]
    with pytest.raises(SecurityException):
        render_str_template(text, {"visitor": "ab"})


@pytest.mark.parametrize("text", ["{{ visitor | missing_filter }}", "{{ visitor is missing_test }}"])
def test_unknown_filter_or_test(tmp_path, text):
    from jinja2 import TemplateAssertionError
    from wayflowcore._utils._templating_helpers import render_str_template

    result = load_template(tmp_path, text)
    assert result["started"] is False
    assert "missing_" in result["answer"]
    entry, = result["templates"]
    assert entry.endswith(" in the template: " + text)
    with pytest.raises(TemplateAssertionError, match="missing_"):
        render_str_template(text, {"visitor": "ab"})


@pytest.mark.parametrize("text,expected", [
    ("{% for c in visitor %}{{ loop.index }}{{ loop.last }}{% endfor %}", "1False2True"),
    ("{{ visitor | upper }}", "AB"),
    ("{{ visitor is string }}", "True"),
    ("{{ visitor[:1] }}", "a"),
    ('{% set loop = {"letters": visitor} %}{% for c in loop.letters %}{{ c }}{% endfor %}', "ab"),
])
def test_allowed_at_render(tmp_path, text, expected):
    from wayflowcore._utils._templating_helpers import render_str_template

    assert load_template(tmp_path, text) == {"started": True, "answer": "", "templates": []}
    assert render_str_template(text, {"visitor": "ab"}) == expected


def test_template_refusal(tmp_path):
    result = load_template(tmp_path, "{% set ns = namespace() %}Hello, {{ visitor }}!")
    assert result["started"] is False
    assert "namespace" in result["answer"]


def test_skipped_file(tmp_path):
    flow = json.loads(check.CONTROL.read_text())
    del flow["metadata"]["cinatra"]["packageName"]
    result = inside(tmp_path, "package", flow)
    assert result["started"] is False
    assert "metadata.cinatra.packageName missing or invalid" in result["answer"]


@pytest.mark.parametrize("contents", ["[]", "not JSON"])
def test_invalid_flow_file(tmp_path, contents):
    path = tmp_path / check.OAS
    path.parent.mkdir(parents=True)
    path.write_text(contents)
    result = inside(tmp_path, "package")
    assert result["started"] is False
    assert "cannot parse metadata.cinatra.packageName" in result["answer"]


OK = b'{"started":true,"answer":"","templates":[]}'
REFUSED = b'{"started":false,"answer":"bad template","templates":["a call"]}'
UNSAFE = b'{"started":true,"answer":"","templates":["a call in the template: {{ f() }}"]}'
FAULT = "The check could not run. This is a fault on our side, not in your package."


class Docker:
    def __init__(self, *, build=0, control=OK, package=OK):
        self.build = build
        self.control = control
        self.package = package
        self.calls = []

    def __call__(self, args, *, timeout, **kwargs):
        self.calls.append(args)
        assert args[0] == "docker"
        if args[1] == "build":
            assert timeout == 300
            assert Path(args[-1]) == Path(__file__).resolve().parents[1]
            output = b"::error::build log\xff"
            if self.build == "timeout":
                raise subprocess.TimeoutExpired(args, timeout, output=output)
            self.image = "sha256:abc"
            Path(args[args.index("--iidfile") + 1]).write_text(self.image + "\n")
            return subprocess.CompletedProcess(args, self.build, output)
        if args[1] == "rm":
            return subprocess.CompletedProcess(args, 0)
        assert args[1] == "run" and timeout == 120
        assert args[-5:-1] == [self.image, "python", "/app/tests/assert_flow_starts.py", "--inside"]
        output = {"control": self.control, "package": self.package}[args[-1]]
        if output == "timeout":
            raise subprocess.TimeoutExpired(args, timeout)
        if isinstance(output, subprocess.CompletedProcess):
            return output
        return subprocess.CompletedProcess(args, 0, output)


@pytest.fixture
def package(tmp_path):
    (tmp_path / "cinatra").mkdir()
    (tmp_path / check.OAS).write_bytes(check.CONTROL.read_bytes())
    return tmp_path


def test_edited_flow_starts_with_stale_marker(package):
    path = package / check.OAS
    marker = {
        "packageName": "@example-org/greeting",
        "packageVersion": "1.0.0",
        "oasSha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "publishedAt": "2026-01-01T00:00:00Z",
    }
    (package / ".cinatra-published.json").write_text(json.dumps(marker))
    flow = json.loads(path.read_text())
    flow["name"] = "Edited greeting"
    path.write_text(json.dumps(flow))
    edited = hashlib.sha256(path.read_bytes()).hexdigest()[:12]
    result = inside(package, "package", expected_log=f"backfill marker package/under-test (oasSha256={edited}")
    assert result == {"started": True, "answer": "", "templates": []}


STALLED_SHUTDOWN = """
import asyncio, contextlib, runpy, sys
sys.path.insert(0, "/app")
import agent_loader

build = agent_loader.build_parent_app

def build_stalled(tree):
    app = build(tree)
    lifespan = app.router.lifespan_context

    @contextlib.asynccontextmanager
    async def stalled(app):
        async with lifespan(app) as state:
            try:
                yield state
            finally:
                await asyncio.sleep(3600)

    app.router.lifespan_context = stalled
    return app

agent_loader.build_parent_app = build_stalled
script = sys.argv.pop(1)
sys.argv[0] = script
runpy.run_path(script, run_name="__main__")
"""


def test_slow_shutdown_is_no_slow_start(package):
    result = inside(package, "package", launch=["-c", STALLED_SHUTDOWN], timeout=60)
    assert result == {"started": True, "answer": "", "templates": []}


def test_loader_reads_package_version(package):
    (package / "package.json").write_text('{"version":"2.3.4"}')
    result = inside(package, "package", expected_log="version=2.3.4)")
    assert result == {"started": True, "answer": "", "templates": []}


def test_no_flow(tmp_path, capsys):
    docker = Docker()
    assert check.host(tmp_path, run=docker) == 0
    assert not docker.calls
    assert "cinatra/oas.json" in capsys.readouterr().out


@pytest.mark.parametrize("separator", [":", ","])
def test_invalid_mount_path(package, separator, capsys):
    path = package / ("sub" + separator + "folder")
    path.mkdir()
    (package / "cinatra").rename(path / "cinatra")
    docker = Docker()
    assert check.host(path, False, docker) == 2
    assert FAULT in capsys.readouterr().out
    assert not docker.calls


@pytest.mark.parametrize("enforce", [True, False])
@pytest.mark.parametrize("options", [
    {"build": 1}, {"build": "timeout"}, {"control": REFUSED}, {"control": "timeout"},
    {"package": b""}, {"package": OK + OK}, {"package": b"noise\n" + OK},
    {"control": UNSAFE},
    {"package": b'{"started":true,"answer":""}'},
    {"package": b'{"started":1,"answer":"","templates":[]}'},
    {"package": b'{"started":true,"answer":null,"templates":[]}'},
    {"package": b'{"started":true,"answer":"","templates":"bad"}'},
    {"package": b'{"started":true,"answer":"","templates":["ok",1]}'},
    {"package": b'{"started":true,"answer":"","templates":[],"extra":0}'},
    {"package": b'{"started":false,"started":true,"answer":"","templates":[]}'},
])
def test_check_fault(package, capsys, enforce, options):
    assert check.host(package, enforce, Docker(**options)) == 2
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("::error::" + FAULT)
    assert lines[1:] == ["build | ::error::build log�"]


@pytest.mark.parametrize("status,stdout", [(1, OK), (0, b"unreadable")])
def test_package_container_fault(package, capsys, status, stdout):
    stderr = b"discarded\n" + b"detail\n" * 11 + b"failure ##[error]bad\n"
    docker = Docker(package=subprocess.CompletedProcess([], status, stdout, stderr))
    assert check.host(package, run=docker) == 2
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("::error::" + FAULT)
    assert lines[1] == "build | ::error::build log�"
    assert lines[2:] == ["runtime | detail"] * 11 + ["runtime | failure # #[error]bad"]


def test_missing_docker(package, capsys):
    def missing(*args, **kwargs):
        raise FileNotFoundError("docker")

    assert check.host(package, False, missing) == 2
    assert capsys.readouterr().out.startswith("::error::" + FAULT)


@pytest.mark.parametrize("enforce,level,status", [(True, "error", 1), (False, "warning", 0)])
@pytest.mark.parametrize("output,message", [
    (REFUSED, "the flow does not start. The runtime answered: bad template"),
    (UNSAFE, "the runtime refuses a template when it is rendered: a call in the template: {{ f() }}"),
    ("timeout", "the flow did not start within 120 seconds."),
])
def test_finding(package, capsys, enforce, level, status, output, message):
    docker = Docker(package=output)
    assert check.host(package, enforce, docker) == status
    assert capsys.readouterr().out == f"::{level} file=cinatra/oas.json::cinatra/oas.json: {message}\n"
    command = docker.calls[-2]
    assert docker.calls[-1] == ["docker", "rm", "-f", command[command.index("--name") + 1]]


def test_template_limit(package, capsys):
    entries = [f"entry {i}\n%0A" for i in range(12)]
    output = json.dumps({"started": True, "answer": "", "templates": entries}).encode()
    assert check.host(package, run=Docker(package=output)) == 1
    prefix = "::error file=cinatra/oas.json::cinatra/oas.json: "
    assert capsys.readouterr().out.splitlines() == [
        f"{prefix}the runtime refuses a template when it is rendered: entry {i} %250A"
        for i in range(10)
    ] + [prefix + "2 more template findings."]


def test_one_escaped_line(package, capsys):
    answer = "bad%0A\r\n\x00\u2028::error:: more ##[error] " + "x" * 1000
    output = json.dumps({"started": False, "answer": answer, "templates": []}).encode()
    assert check.host(package, run=Docker(package=output)) == 1
    line, = capsys.readouterr().out.splitlines()
    assert "bad%250A ::error:: more # #[error] " in line
    assert line.endswith("…")


def test_isolated_runs(package, capsys):
    docker = Docker()
    assert check.host(package, run=docker) == 0
    line, = capsys.readouterr().out.splitlines()
    assert line == "cinatra/oas.json: the flow starts."
    _, control, remove_control, subject, remove_subject = docker.calls
    assert control[-1] == "control" and "--mount" not in control
    assert subject[-1] == "package"
    assert control[control.index("--name") + 1] != subject[subject.index("--name") + 1]
    for command, remove in ((control, remove_control), (subject, remove_subject)):
        assert remove == ["docker", "rm", "-f", command[command.index("--name") + 1]]
        assert command[command.index("--network") + 1] == "none"
        assert command[command.index("--pull") + 1] == "never"
        assert command[command.index("--memory") + 1] == "2g"
    mount = subject[subject.index("--mount") + 1]
    assert mount == f"type=bind,src={package.resolve()},dst=/package,readonly"
