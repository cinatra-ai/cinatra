"""Exercise the real loader in a child process and the host with a Docker stand-in."""

import hashlib
import json
import math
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
    first, second = result.stdout.splitlines()
    start = json.loads(first)
    reading = json.loads(second)
    assert start.keys() == {"started", "answer", "seconds"}
    assert reading.keys() == {"templates", "seconds"}
    for data in (start, reading):
        seconds = data.pop("seconds")
        assert type(seconds) in (float, int) and math.isfinite(seconds) and seconds >= 0
    return {**start, **reading}


def test_control_starts(tmp_path):
    result = inside(tmp_path, "control", expected_log="backfill marker example-org/greeting ")
    assert result == {"started": True, "answer": "", "templates": []}


def load_template(tmp_path, text):
    flow = json.loads(check.CONTROL.read_text())
    flow["$referenced_components"]["greet"]["template"] = text
    return inside(tmp_path, "package", flow)


@pytest.mark.parametrize("place,wrapper", [
    ("plain", "{}"),
    ("condition", "{% if visitor %}{}{% endif %}"),
    ("loop", "{% for letter in visitor %}{}{% endfor %}"),
    ("macro", "{% macro greet() %}{}{% endmacro %}"),
])
@pytest.mark.parametrize("bad,good,reason,expected", [
    ("visitor.upper()", "visitor", "a call", "ab"),
    ("visitor | missing_filter", "visitor | upper", "an unknown filter 'missing_filter'", "AB"),
    ("visitor is missing_test", "visitor is string", "an unknown test 'missing_test'", "True"),
])
def test_template_expressions(tmp_path, place, wrapper, bad, good, reason, expected):
    from jinja2 import TemplateAssertionError, TemplateRuntimeError
    from wayflowcore._utils._templating_helpers import SecurityException, render_str_template

    template = wrapper.replace("{}", "{{ expression }}")
    refused = template.replace("expression", bad)
    allowed = template.replace("expression", good)
    result = load_template(tmp_path / "bad", refused)
    assert result["templates"] == [f"{reason} in the template: {refused}"]
    unknown = "missing_" in bad
    if unknown and place != "condition":
        assert result["started"] is False
        assert "missing_" in result["answer"]
    else:
        assert result["started"] is True, result["answer"]
    assert load_template(tmp_path / "good", allowed) == {"started": True, "answer": "", "templates": []}

    # An uncalled macro never draws its body.
    if place == "macro":
        return
    if unknown:
        error = TemplateRuntimeError if place == "condition" else TemplateAssertionError
        with pytest.raises(error, match="missing_"):
            render_str_template(refused, {"visitor": "ab"})
    else:
        with pytest.raises(SecurityException):
            render_str_template(refused, {"visitor": "ab"})
    assert render_str_template(allowed, {"visitor": "ab"}) == expected * (2 if place == "loop" else 1)


@pytest.mark.parametrize("text", [
    "{% if not visitor %}no{% elif visitor %}{{ visitor | missing_filter }}{% endif %}",
    "{% if not visitor %}no{% else %}{{ visitor | missing_filter }}{% endif %}",
    "{{ visitor | missing_filter if visitor else 'no' }}",
    "{% filter missing_filter %}{{ visitor }}{% endfilter %}",
])
def test_unknown_filter_positions(tmp_path, text):
    from jinja2 import TemplateAssertionError, TemplateRuntimeError
    from wayflowcore._utils._templating_helpers import render_str_template

    result = load_template(tmp_path, text)
    assert result["templates"] == [f"an unknown filter 'missing_filter' in the template: {text}"]
    with pytest.raises((TemplateAssertionError, TemplateRuntimeError), match="missing_filter"):
        render_str_template(text, {"visitor": "ab"})


@pytest.mark.parametrize("text,reason", [
    ("{{ visitor.upper() }}" + "x" * 170, "a call"),
    ("{% macro greet(name) %}{{ name }}{% endmacro %}{{ greet(visitor) }}", "a call"),
    ("{% macro wrap(x) %}{{ caller() }}{% endmacro %}{% call wrap(visitor) %}hi{% endcall %}", "a call"),
    ('{{ (visitor if visitor else "x").upper() }}', "a call"),
    ('{{ (visitor or "x").upper() }}', "a call"),
    ('{{ (visitor | default("x")).upper() }}', "a call"),
    ('{{ visitor["upper"]() }}', "a call"),
])
def test_refused_at_render(tmp_path, text, reason):
    from wayflowcore._utils._templating_helpers import SecurityException, render_str_template

    result = load_template(tmp_path, text)
    assert result["started"] is True, result["answer"]
    assert result["templates"] == [f"{reason} in the template: {text[:160]}"]
    with pytest.raises(SecurityException):
        render_str_template(text, {"visitor": "ab"})


@pytest.mark.parametrize("text,expected", [
    ("{% for c in visitor %}{{ loop.index }}{{ loop.last }}{% endfor %}", "1False2True"),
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


STARTED = b'{"started":true,"answer":"","seconds":1}\n'
FAILED = b'{"started":false,"answer":"bad template","seconds":1}\n'
READ = b'{"templates":[],"seconds":10}\n'
OK = STARTED + READ
REFUSED = FAILED + b'{"templates":["a call"],"seconds":1}\n'
UNSAFE = STARTED + b'{"templates":["a call in the template: {{ f() }}"],"seconds":1}\n'
LATE_START = STARTED.replace(b":1}", b":120.1}")
LATE_READ = READ.replace(b"10", b"10.1")
START_TIMEOUT = "the flow did not start within 120 seconds."
READ_TIMEOUT = "the flow starts, but its templates could not be read within 10 seconds."
STOPPED = "The {} container did not end after its result and was stopped.\n"
SUCCESS = "cinatra/oas.json: the flow starts.\n"
FAULT = "The check could not run. This is a fault on our side, not in your package."


class Docker:
    def __init__(self, *, build=0, control=OK, package=OK, remove_control=0, remove_package=0):
        self.build = build
        self.control = control
        self.package = package
        self.removal = {"control": remove_control, "package": remove_package}
        self.names = {}
        self.calls = []

    def assert_removed(self):
        for i, command in enumerate(self.calls):
            if command[1] == "run":
                name = command[command.index("--name") + 1]
                assert self.calls[i + 1] == ["docker", "rm", "-f", name]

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
            assert timeout == 15
            status = self.removal[self.calls[-2][-1]]
            if status == "timeout":
                raise subprocess.TimeoutExpired(args, timeout, stderr=b"removal stalled\n")
            return subprocess.CompletedProcess(args, status, stderr=b"removal failed\n" if status else b"")
        assert args[1] == "run" and timeout == {"control": 120, "package": 145}[args[-1]]
        self.names[args[-1]] = args[args.index("--name") + 1]
        assert args[-5:-1] == [self.image, "python", "/app/tests/assert_flow_starts.py", "--inside"]
        output = {"control": self.control, "package": self.package}[args[-1]]
        if isinstance(output, tuple):
            launch, start, reading = output
            if launch + start > timeout:
                raise subprocess.TimeoutExpired(args, timeout, output=b"")
            output = json.dumps({"started": True, "answer": "", "seconds": start}).encode() + b"\n"
            if launch + start + reading > timeout:
                raise subprocess.TimeoutExpired(args, timeout, output=output)
            output += json.dumps({"templates": [], "seconds": reading}).encode() + b"\n"
        if output == "timeout":
            raise subprocess.TimeoutExpired(args, timeout)
        if isinstance(output, subprocess.TimeoutExpired):
            raise output
        if isinstance(output, subprocess.CompletedProcess):
            return output
        return subprocess.CompletedProcess(args, 0, output)


@pytest.fixture
def package(tmp_path):
    (tmp_path / "cinatra").mkdir()
    (tmp_path / check.OAS).write_bytes(check.CONTROL.read_bytes())
    return tmp_path


@pytest.mark.parametrize("launch,start,reading,message", [
    (2, 119.5, 9.5, None),
    (14, 120, 10, None),
    (2, 120.5, 1, START_TIMEOUT),
    (2, 100, 10.5, READ_TIMEOUT),
    (2, 200, 0, START_TIMEOUT),
    (2, 100, 60, READ_TIMEOUT),
])
def test_package_times(package, capsys, launch, start, reading, message):
    docker = Docker(package=(launch, start, reading))
    status = check.host(package, run=docker)
    if message is None:
        assert status == 0
        assert capsys.readouterr().out == SUCCESS
    else:
        assert status == 1
        assert capsys.readouterr().out == f"::error file=cinatra/oas.json::cinatra/oas.json: {message}\n"
    docker.assert_removed()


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


STALLED_READING = """
import runpy, sys, time

script = sys.argv.pop(1)
sys.argv[0] = script
main = runpy.run_path(script)["main"]
main.__globals__["check_templates"] = lambda texts: time.sleep(3600)
main()
"""


def test_stalled_reading_reports_start(package):
    with pytest.raises(subprocess.TimeoutExpired) as caught:
        inside(package, "package", launch=["-c", STALLED_READING], timeout=15)
    first, empty = caught.value.stdout.split(b"\n")
    assert empty == b""
    start = json.loads(first)
    assert 0 <= start.pop("seconds") <= 15
    assert start == {"started": True, "answer": ""}


STALLED_EXIT = """
import os, runpy, sys, time

script = sys.argv.pop(1)
sys.argv[0] = script
os._exit = lambda status: time.sleep(3600)
runpy.run_path(script, run_name="__main__")
"""


def test_stalled_exit_keeps_result(package, capsys):
    with pytest.raises(subprocess.TimeoutExpired) as caught:
        inside(package, "package", launch=["-c", STALLED_EXIT], timeout=15)
    docker = Docker(package=subprocess.TimeoutExpired([], 145, output=caught.value.stdout))
    assert check.host(package, run=docker) == 0
    assert capsys.readouterr().out == STOPPED.format("package") + SUCCESS
    docker.assert_removed()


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
    {"package": STARTED},
    {"package": STARTED + b"noise\n"},
    {"package": b'{"started":true,"answer":""}\n' + READ},
    {"package": OK.replace(b"true", b"1")},
    {"package": OK.replace(b'""', b"null")},
    {"package": OK.replace(b"[]", b'"bad"')},
    {"package": OK.replace(b"[]", b'["ok",1]')},
    {"package": OK.replace(b"[]", b'[],"extra":0')},
    {"package": OK.replace(b"true", b'false,"started":true')},
    {"package": OK.replace(b"[]", b'[],"templates":[]')},
    {"package": STARTED + b'{"templates":[]}\n'},
    {"package": subprocess.TimeoutExpired([], 145, output=b"noise\n")},
    {"package": subprocess.TimeoutExpired([], 145, output=OK + b"extra")},
    {"package": subprocess.TimeoutExpired([], 145, output=STARTED + b"noise\n")},
    {"package": subprocess.TimeoutExpired([], 145, output=OK.replace(b"[]", b"[1]"))},
    {"package": subprocess.TimeoutExpired([], 145, output=STARTED.replace(b"true", b"1"))},
    *({"package": data} for value in (b"true", b"-1", b"NaN", b"1e999", b'"1"', b"null")
      for data in (STARTED.replace(b"1", value) + READ, STARTED + READ.replace(b"10", value))),
])
def test_check_fault(package, capsys, enforce, options):
    docker = Docker(**options)
    assert check.host(package, enforce, docker) == 2
    docker.assert_removed()
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("::error::" + FAULT)
    if "package" in options:
        assert "returned no readable result" in lines[0]
    if options.get("control") == "timeout":
        assert "The control exceeded 120 seconds." in lines[0]
    assert lines[1:] == ["build | ::error::build log�"]


@pytest.mark.parametrize("enforce", [True, False])
@pytest.mark.parametrize("status,stdout", [(1, OK), (0, b"unreadable")])
def test_package_container_fault(package, capsys, enforce, status, stdout):
    stderr = b"discarded\n" + b"detail\n" * 11 + b"failure ##[error]bad\n"
    docker = Docker(package=subprocess.CompletedProcess([], status, stdout, stderr))
    assert check.host(package, enforce, docker) == 2
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("::error::" + FAULT)
    assert lines[1] == "build | ::error::build log�"
    assert lines[2:] == ["runtime | detail"] * 11 + ["runtime | failure # #[error]bad"]


@pytest.mark.parametrize("enforce", [True, False])
@pytest.mark.parametrize("mode,timeout", [("control", 120), ("package", 145)])
@pytest.mark.parametrize("removal,reason,detail", [
    (1, "failed", "removal failed"),
    ("timeout", "timed out", "removal stalled"),
])
@pytest.mark.parametrize("output", [OK, "stalled", "timeout", b"unreadable"])
def test_removal_fault(package, capsys, enforce, mode, timeout, removal, reason, detail, output):
    if output == "stalled":
        output = subprocess.TimeoutExpired([], timeout, output=OK)
    docker = Docker(**{mode: output, f"remove_{mode}": removal})
    assert check.host(package, enforce, docker) == 2
    docker.assert_removed()
    assert capsys.readouterr().out.splitlines() == [
        f"::error::{FAULT} Removing the {mode} container {docker.names[mode]} {reason}.",
        "build | ::error::build log�",
        f"runtime | {detail}",
    ]


@pytest.mark.parametrize("mode", ["control", "package"])
def test_run_and_removal_failed(package, capsys, mode):
    run = subprocess.CompletedProcess([], 1, OK, b"run failed\n")
    docker = Docker(**{mode: run, f"remove_{mode}": 1})
    assert check.host(package, run=docker) == 2
    docker.assert_removed()
    assert capsys.readouterr().out.splitlines() == [
        f"::error::{FAULT} The {mode} container exited with status 1. "
        f"Removing the {mode} container {docker.names[mode]} failed.",
        "build | ::error::build log�",
        "runtime | run failed",
    ]


@pytest.mark.parametrize("enforce", [True, False])
@pytest.mark.parametrize("mode,timeout", [("control", 120), ("package", 145)])
def test_timeout_after_success(package, capsys, enforce, mode, timeout):
    docker = Docker(**{mode: subprocess.TimeoutExpired([], timeout, output=OK)})
    assert check.host(package, enforce, docker) == 0
    assert capsys.readouterr().out == STOPPED.format(mode) + SUCCESS
    assert docker.calls[-2][-1] == "package"
    docker.assert_removed()


@pytest.mark.parametrize("enforce", [True, False])
def test_control_timeout_after_start(package, capsys, enforce):
    docker = Docker(control=subprocess.TimeoutExpired([], 120, output=STARTED))
    assert check.host(package, enforce, docker) == 2
    assert capsys.readouterr().out.splitlines()[0] == f"::error::{FAULT} The control exceeded 120 seconds."
    docker.assert_removed()


def test_missing_docker(package, capsys):
    def missing(*args, **kwargs):
        raise FileNotFoundError("docker")

    assert check.host(package, False, missing) == 2
    assert capsys.readouterr().out.startswith("::error::" + FAULT)


@pytest.mark.parametrize("enforce,level,status", [(True, "error", 1), (False, "warning", 0)])
@pytest.mark.parametrize("output,message", [
    (REFUSED, "the flow does not start. The runtime answered: bad template"),
    (UNSAFE, "the runtime refuses a template when it is rendered: a call in the template: {{ f() }}"),
    ("timeout", START_TIMEOUT),
    (subprocess.TimeoutExpired([], 145, output=b'{"started":tr'), START_TIMEOUT),
    (subprocess.TimeoutExpired([], 145, output=STARTED), READ_TIMEOUT),
    (subprocess.TimeoutExpired([], 145, output=STARTED + READ[:10]), READ_TIMEOUT),
    (subprocess.TimeoutExpired([], 145, output=LATE_START), START_TIMEOUT),
    (subprocess.TimeoutExpired([], 145, output=FAILED), "the flow does not start. The runtime answered: bad template"),
    (LATE_START + READ.replace(b"10", b"1"), START_TIMEOUT),
    (STARTED + LATE_READ, READ_TIMEOUT),
    (FAILED + LATE_READ, "the flow does not start. The runtime answered: bad template"),
])
def test_finding(package, capsys, enforce, level, status, output, message):
    docker = Docker(package=output)
    assert check.host(package, enforce, docker) == status
    assert capsys.readouterr().out == f"::{level} file=cinatra/oas.json::cinatra/oas.json: {message}\n"
    command = docker.calls[-2]
    assert docker.calls[-1] == ["docker", "rm", "-f", command[command.index("--name") + 1]]


@pytest.mark.parametrize("enforce,level,status", [(True, "error", 1), (False, "warning", 0)])
@pytest.mark.parametrize("output,message", [
    (REFUSED, "the flow does not start. The runtime answered: bad template"),
    (UNSAFE, "the runtime refuses a template when it is rendered: a call in the template: {{ f() }}"),
    (LATE_START + READ, START_TIMEOUT),
    (STARTED + LATE_READ, READ_TIMEOUT),
])
def test_timeout_after_finding(package, capsys, enforce, level, status, output, message):
    docker = Docker(package=subprocess.TimeoutExpired([], 145, output=output))
    assert check.host(package, enforce, docker) == status
    expected = f"::{level} file=cinatra/oas.json::cinatra/oas.json: {message}\n"
    assert capsys.readouterr().out == STOPPED.format("package") + expected
    docker.assert_removed()


def test_template_limit(package, capsys):
    entries = [f"entry {i}\n%0A" for i in range(12)]
    output = STARTED + json.dumps({"templates": entries, "seconds": 1}).encode() + b"\n"
    assert check.host(package, run=Docker(package=output)) == 1
    prefix = "::error file=cinatra/oas.json::cinatra/oas.json: "
    assert capsys.readouterr().out.splitlines() == [
        f"{prefix}the runtime refuses a template when it is rendered: entry {i} %250A"
        for i in range(10)
    ] + [prefix + "2 more template findings."]


def test_one_escaped_line(package, capsys):
    answer = "bad%0A\r\n\x00\u2028::error:: more ##[error] " + "x" * 1000
    output = json.dumps({"started": False, "answer": answer, "seconds": 1}).encode() + b"\n" + READ
    assert check.host(package, run=Docker(package=output)) == 1
    line, = capsys.readouterr().out.splitlines()
    assert "bad%250A ::error:: more # #[error] " in line
    assert line.endswith("…")


def test_isolated_runs(package, capsys):
    docker = Docker(package=STARTED.replace(b":1}", b":120}") + READ)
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
